/** Provider-neutral operations for observing and managing a pod's place on a node. */
import type { ExecResult } from './exec.js';
import type { ParsedApplyRequest, ParsedApplyResult } from './settings.js';

/** The caller's start fence refused an operation that could start a pod. */
export class StartRefusedError extends Error {
  constructor(name: string) {
    super(`Start refused for ${name}`);
    this.name = 'StartRefusedError';
  }
}

/** State normalized across providers; the original state is also retained. */
export type PodStatus = 'running' | 'stopped' | 'frozen' | 'other';

/** A reported IPv4 address and its provider-reported scope. */
export interface PodIPv4Address {
  readonly address: string;
  readonly scope: 'global' | 'link' | 'local';
}

/** An observed place where a pod lives. */
export interface PodInfo {
  /** Provider-local name. */
  readonly name: string;
  /** Normalized lifecycle state. */
  readonly status: PodStatus;
  /** Unmodified provider state. */
  readonly rawStatus: string;
  /** Configuration entries reported by the provider. */
  readonly metadata: Readonly<Record<string, string>>;
  /** Provider-assigned stable identity, when available. */
  readonly instanceId?: string;
  /** Global IPv4 addresses keyed by provider device key, when reported. */
  readonly ipv4ByDevice?: Readonly<Record<string, readonly string[]>>;
  /** IPv4 observations in source order by guest interface; absent without network state. */
  readonly ipv4ByInterface?: Readonly<Record<string, readonly PodIPv4Address[]>>;
}

/** Resource counters; omitted values are unavailable. LXD also omits ambiguous zeroes. */
export interface PodSample {
  /** CPU time in nanoseconds since start, when the provider can establish it. */
  readonly cpuNanoseconds?: number;
  /** Memory in use, in bytes. */
  readonly memoryBytes?: number;
  /** Swap in use, in bytes, when the provider can establish it. */
  readonly swapBytes?: number;
  /** Used bytes by disk device where measurable. */
  readonly diskBytes?: Readonly<Record<string, number>>;
}

/** Input forwarded to a command running in a pod. */
export interface GuestExecOptions {
  /** Environment variables added to the guest command. */
  readonly env?: Readonly<Record<string, string>>;
  /** Bytes written to the guest command's standard input. */
  readonly stdin?: string | Uint8Array;
}

/** Common lifecycle and observation mechanisms; callers serialize lifecycle changes. */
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
  /** Create and start a pod's place from an image. */
  launch(image: string, name: string): Promise<void>;
  /** Create without starting. */
  create(image: string, name: string): Promise<void>;
  /** Start a stopped place; a frozen place is resumed. */
  start(name: string): Promise<void>;
  /** Gracefully stop without forcing after the caller's timeout. */
  stop(name: string, settings: { timeoutSeconds: number }): Promise<void>;
  /** Stop forcibly. */
  forceStop(name: string): Promise<void>;
  /** Freeze execution while preserving memory. */
  pause(name: string): Promise<void>;
  /** Resume only a frozen place. */
  resume(name: string): Promise<void>;
  /** Restart the place. */
  restart(name: string): Promise<void>;
  /** Remove without forcing a running place. */
  remove(name: string): Promise<void>;
  /** Remove even if running. */
  forceRemove(name: string): Promise<void>;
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
  /** Check for unfinished provider operations for this place. */
  pendingOperations(name: string): Promise<boolean>;
  /** Export to a node-local archive without replacing a destination on failure. */
  export(name: string, archive: string): Promise<void>;
  /** Import a node-local archive into a caller-selected storage pool. */
  import(archive: string, name: string, storage: string): Promise<void>;
}
