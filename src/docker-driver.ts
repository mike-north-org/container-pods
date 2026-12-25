/** Beta Docker Engine composition. Each writer owns one invocation boundary. */
import type { PodDriver } from './pod-driver.js';
import { dockerAdmission, type DockerExecOptions } from './docker/admission.js';
import { dockerLifecycle } from './docker/lifecycle.js';
import { dockerObservations } from './docker/observations.js';
import { dockerApply, type MemorySwap } from './docker/memory.js';
import { option } from './docker/transport.js';

type Lifecycle = ReturnType<typeof dockerLifecycle>;
type Configuration = Parameters<typeof dockerLifecycle>[0];

/** Explicit node, ownership, process and resource choices. @beta */
export interface DockerDriverOptions extends Configuration {
  /** Trusted absolute path to the local root daemon executable. */
  dockerd: string;
  /** Fresh local, exclusive and quiescent grant per dispatch. Withhold after uncertainty until reconciled. */
  authorize: NonNullable<Configuration['authorize']>;
  /** Combined memory and swap bytes, unlimited swap or disabled updates. */
  memorySwap: MemorySwap;
}

/** Buffered Engine delivery. Descendants can cause output loss even on normal exit. @beta */
export interface DockerExecResult {
  /** Exit corroborated by registration, event and terminal inspection. */
  readonly exitCode: number;
  /** Docker does not establish a guest signal. */
  readonly signal: null;
  /** Text decoded from Engine-delivered stdout only. */
  readonly stdout: string;
  /** Text decoded from Engine-delivered stderr only. */
  readonly stderr: string;
  /** Bytes delivered on stdout, including merged terminal output in TTY mode. */
  readonly stdoutBytes: Uint8Array;
  /** Bytes delivered on stderr, empty for TTY. */
  readonly stderrBytes: Uint8Array;
}

/** Linux cgroup v2 Docker provider. No archive import/export, device management or runtime tmpfs. @beta */
export interface DockerDriver extends PodDriver {
  /** Provider discriminator. */
  readonly kind: 'docker';
  /** Publish immutable creation metadata atomically. Never set the token key later. */
  create: Lifecycle['create'];
  /** Create with immutable keys and start only the resulting publication. */
  launch: Lifecycle['launch'];
  /** Discard unresolved registrations only by explicit request. */
  forceStop: Lifecycle['forceStop'];
  /** Explicit discard permits deletion despite pending execs. */
  forceRemove: Lifecycle['forceRemove'];
  /** Read immutable creation labels with the full container ID. */
  observeCreation: Lifecycle['observeCreation'];
  /** Read merged metadata, optionally requiring the full container ID. */
  get: Lifecycle['get'];
  /** Mutable overrides cannot change creation keys. */
  setMetadata: Lifecycle['setMetadata'];
  /** Each row is independent. Inventory exceeding the 4 MiB reader limit rejects without partial results. */
  list: Lifecycle['list'];
  /** Negative observations cannot prove quiescence. */
  pendingOperations: Lifecycle['pendingOperations'];
  /** Cumulative CPU and charged memory only when run continuity is proven. */
  samples: ReturnType<typeof dockerObservations>['samples'];
  /** Only memoryMax set can write. Zero-write labels under forbidden outside change are best effort.
   * After ambiguity reconcile and renew authority, then reapply the same pair against the full ID.
   * This is another write. Only enforced verifies both stored and live limits. */
  apply: ReturnType<typeof dockerApply>;
  /** A background process holding output open more than two seconds after exit can
   * cause Engine cutoff and lost bytes even with normal exit. After an indeterminate
   * exec withhold new start, restart and resume grants until reconciled. */
  exec(
    name: string,
    argv: readonly string[],
    settings?: DockerExecOptions,
  ): Promise<DockerExecResult>;
}

/** Construct a beta driver without node access. Keep the trusted local socket,
 * private directory and lock files stable for every publication's lifetime.
 * Serialize grants and exclude outside writers. GPU, TUN and IP pinning are unavailable.
 * @beta */
export function createDockerDriver(input: DockerDriverOptions): DockerDriver {
  if (
    typeof option(input, 'authorize') !== 'function' ||
    typeof option(input, 'dockerd') !== 'string'
  )
    throw TypeError('Invalid Docker authority');
  const execute = dockerAdmission(input, 'exec');
  return {
    ...dockerLifecycle(input),
    ...dockerObservations(input),
    apply: dockerApply(input),
    exec: (name, argv, settings) => execute(name, undefined, argv, settings),
  };
}
