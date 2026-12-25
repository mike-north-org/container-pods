/** Provider-neutral operations for observing and managing a pod's place on a node. */
import type { ExecResult } from './exec.js';
import type { ParsedApplyRequest, ParsedApplyResult } from './settings.js';

/** A named pod no longer has the identity selected by the caller. @public */
export class PodReplacedError extends Error {
  /** Identity selected by the caller. */
  readonly expectedInstanceId: string;
  /** Observed identity, or undefined when the provider has none. */
  readonly actualInstanceId: string | undefined;
  /** Preserve the expected and observed incarnation identities. */
  constructor(expectedInstanceId: string, actualInstanceId: string | undefined) {
    super('Pod incarnation differs from the expected identity');
    this.name = 'PodReplacedError';
    this.expectedInstanceId = expectedInstanceId;
    this.actualInstanceId = actualInstanceId;
  }
}

/** Restrict a lifecycle operation to a previously observed incarnation. @public */
export interface PodIdentityOptions {
  /** Required provider identity; a missing identity does not match and raises PodReplacedError. */
  readonly expectedInstanceId?: string;
}

/** Name and incarnation presented to a start fence when known. @public */
export interface PodStartIdentity {
  /** Provider-local name. */
  readonly name: string;
  /** Observed or newly assigned incarnation identity. */
  readonly instanceId?: string;
}

/** The caller's start fence refused an operation that could start a pod. @public */
export class StartRefusedError extends Error {
  /** Identify the pod whose admission was refused. */
  constructor(name: string) {
    super(`Start refused for ${name}`);
    this.name = 'StartRefusedError';
  }
}

/** State normalized across providers; the original state is also retained. @public */
export type PodStatus = 'running' | 'stopped' | 'frozen' | 'other';

/** A reported IPv4 address and its provider-reported scope. @public */
export interface PodIPv4Address {
  /** Address as reported by the provider. */
  readonly address: string;
  /** Provider-reported reachability scope. */
  readonly scope: 'global' | 'link' | 'local';
}

/** An observed place where a pod lives. @public */
export interface PodInfo {
  /** Provider-local name. */
  readonly name: string;
  /** Normalized lifecycle state. */
  readonly status: PodStatus;
  /** Unmodified provider state. */
  readonly rawStatus: string;
  /** Snapshot of inspectable current-user processes and recorded guests; uninspectable counts excluded cwd checks. Independent of lifecycle status. */
  readonly drain?:
    | {
        /** No attributable live processes were observed. */
        readonly status: 'drained';
        /** Process observation scope. */
        readonly scope: 'current-user';
        /** Processes excluded because their working directories could not be inspected. */
        readonly uninspectable: number;
      }
    | {
        /** Attributable live processes remain. */
        readonly status: 'not-drained';
        /** Process observation scope. */
        readonly scope: 'current-user';
        /** Attributable live process IDs. */
        readonly pids: readonly number[];
        /** Processes excluded because their working directories could not be inspected. */
        readonly uninspectable: number;
      }
    | {
        /** The observation could not establish drain state. */
        readonly status: 'undetermined';
        /** Process observation scope. */
        readonly scope: 'current-user';
        /** Why the drain state could not be established. */
        readonly reason: string;
      };
  /** Configuration entries reported by the provider. */
  readonly metadata: Readonly<Record<string, string>>;
  /** Provider-assigned stable identity, when available. */
  readonly instanceId?: string;
  /** Incarnation associated with initial metadata, when the provider records it. */
  readonly creationInstanceId?: string;
  /** Global IPv4 addresses keyed by provider device key, when reported. */
  readonly ipv4ByDevice?: Readonly<Record<string, readonly string[]>>;
  /** IPv4 observations in source order by guest interface; absent without network state. */
  readonly ipv4ByInterface?: Readonly<Record<string, readonly PodIPv4Address[]>>;
}

/**
 * CPU time and memory, swap, and disk usage observations; omitted values are
 * unavailable. Network and cumulative disk I/O counters are not exposed.
 * LXD also omits ambiguous zeroes.
 * @public
 */
export interface PodSample {
  /** Exact cumulative CPU nanoseconds since start; absent when unavailable or stopped. */
  readonly cpuNanoseconds?: bigint;
  /** Memory in use, in bytes. */
  readonly memoryBytes?: number;
  /** Swap in use, in bytes, when the provider can establish it. */
  readonly swapBytes?: number;
  /** Used bytes by disk device where measurable. */
  readonly diskBytes?: Readonly<Record<string, number>>;
}

/** Pending operation observation; skipped rows make a negative result incomplete. @public */
export interface PodPendingOperations {
  /** Whether a validated unfinished operation refers to the pod. */
  readonly pending: boolean;
  /** Number of operation rows that could not be interpreted. */
  readonly skipped: number;
}

/** Input forwarded to a command running in a pod. @public */
export interface GuestExecOptions {
  /** Environment variables added to the guest command. */
  readonly env?: Readonly<Record<string, string>>;
  /** Bytes written to the guest command's standard input. */
  readonly stdin?: string | Uint8Array;
}

/**
 * Common lifecycle and observation mechanisms; callers serialize lifecycle changes.
 * LXD lifecycle checks cannot prevent replacement between observation and the request,
 * so callers must continue to serialize lifecycle changes.
 * @public
 */
export interface PodDriver {
  /**
   * Apply independent requested settings exactly, without rescaling or rounding.
   * Enforced means observed in effect; configured-only means stored but not
   * observed in effect. Unsupported means no exact expression was written;
   * failed reports a preflight read failure or a rejected or failed write.
   * Leave actions have no outcome.
   * Only parser-owned requests are accepted and results are parser-owned.
   * LXD memory limits require container instances and page alignment: 4096
   * bytes on x86_64 and s390x, 65536 bytes on other or unknown architectures.
   * Its observed limit is for the instance; ancestors may impose lower limits.
   * LXD reports clear as configured-only because its state API cannot distinguish
   * an unlimited cgroup from an unreadable one.
   * LXD uses the instance ETag for changes fenced by its instance and profile
   * APIs; conflicts are reported and never retried. Profile data is included at
   * check time, but can change before the server reloads profiles. The ETag
   * excludes description, so a concurrent description edit can be lost. LXD
   * internal writers can bypass the update lock: a concurrent DevLXD volatile
   * update can be reverted (https://github.com/canonical/lxd/issues/18833).
   * Conditional writes require LXD 5.18 or the 5.0.3 backport, checked on the
   * serving member. Serialize lifecycle operations.
   */
  apply(name: string, request: ParsedApplyRequest): Promise<ParsedApplyResult>;
  /** Provider kind implemented by this driver. */
  readonly kind: string;
  /**
   * Create and start a pod's place from an image. Where supported, supply a
   * unique creation token in provider-specific initial metadata and compare it
   * with a later observation after an uncertain failure. Keep the observed
   * instanceId for subsequent identity-fenced operations.
   */
  launch(image: string, name: string): Promise<void>;
  /** Create without starting; the same creation-token recovery recipe applies. */
  create(image: string, name: string): Promise<void>;
  /** Start a stopped place; a frozen place is resumed. */
  start(name: string, options?: PodIdentityOptions): Promise<void>;
  /** Gracefully stop without forcing after the caller's timeout. Bare stop closes admission without waiting for existing processes. */
  stop(
    name: string,
    settings: {
      /** Maximum graceful stop wait in seconds. */
      timeoutSeconds: number;
    } & PodIdentityOptions,
  ): Promise<void>;
  /** Stop forcibly. */
  forceStop(name: string, options?: PodIdentityOptions): Promise<void>;
  /** Freeze execution while preserving memory. */
  pause(name: string, options?: PodIdentityOptions): Promise<void>;
  /** Resume only a frozen place. */
  resume(name: string, options?: PodIdentityOptions): Promise<void>;
  /** Restart the place. */
  restart(name: string, options?: PodIdentityOptions): Promise<void>;
  /** Remove without forcing a running place; bare removal requires an established drain observation. */
  remove(name: string, options?: PodIdentityOptions): Promise<void>;
  /** Remove even if running; bare removal can delete a workspace under live processes. */
  forceRemove(name: string, options?: PodIdentityOptions): Promise<void>;
  /** List observed places. */
  list(): Promise<PodInfo[]>;
  /** Observe one place or return undefined if absent. */
  get(name: string): Promise<PodInfo | undefined>;
  /** Run a guest command, returning nonzero exits as results. */
  exec(name: string, argv: readonly string[], settings?: GuestExecOptions): Promise<ExecResult>;
  /** Set configuration metadata. */
  setMetadata(name: string, entries: Readonly<Record<string, string>>): Promise<void>;
  /** Read available resource counters. */
  samples(name: string): Promise<PodSample>;
  /** Report configurable mechanisms, without probing host support. */
  capabilities(): readonly string[];
  /** Check for unfinished operations; skipped rows leave a negative result incomplete. */
  pendingOperations(name: string): Promise<PodPendingOperations>;
  /** Export to a node-local archive without replacing a destination on failure. */
  export(name: string, archive: string): Promise<void>;
  /**
   * Import a node-local archive into a caller-selected storage pool. LXD archives
   * carry config tokens, so a match after import does not prove the original
   * incarnation; a caller restoring an archive should stamp a fresh token.
   */
  import(archive: string, name: string, storage: string): Promise<void>;
}
