/** Read-only Docker node observations, separate from resource configuration or preparation. */
import { dispatch, DockerTransportError, nodePath } from './transport.js';
import type { Exec } from '../exec.js';

/** Caller-selected locations on the same node as the socket. @beta */
export interface DockerInspectionOptions {
  /** Sole node execution boundary, with byte capture and cancellation. */
  readonly exec: Exec;
  /** Absolute path to node Python 3.10 or newer. */
  readonly python: string;
  /** Trusted absolute Unix socket path. */
  readonly socket: string;
  /** Deadline per helper invocation including interpreter startup. */
  readonly timeoutMs: number;
  /** Private coordination directory for the provider. */
  readonly stateDirectory: string;
}

/** Node observations preceding any choice of runtime or workspace. @beta */
export type DockerNodeInspection =
  | {
      /** Interpreter version found on the node. */
      readonly python: string;
      /** Interpreter cannot run the probe. */
      readonly status: 'unsupported-python';
    }
  | {
      /** Interpreter running the helper. */
      readonly python: string;
      /** Executor kernel family, including Darwin for Desktop. */
      readonly host: string;
      /** Executor machine architecture. */
      readonly architecture: string;
      /** Host-visible unified controllers, null when unavailable. The node administrator is trusted to preserve the cgroup v2 mount and avoid substituting another controller file via a bind mount. */
      readonly controllers: readonly string[] | null;
      /** Observed state path without a write test. */
      readonly state:
        | {
            /** An existing directory was opened. */
            readonly kind: 'directory';
            /** Whether the executor owns this directory. */
            readonly owned: boolean;
            /** Observed POSIX permission and special bits. */
            readonly mode: number;
          }
        | {
            /** Reason directory metadata is unavailable. */
            readonly kind: 'missing' | 'symlink' | 'other' | 'unknown';
          };
      /** Server evidence or the stage that failed. */
      readonly engine:
        | {
            /** Successful reads are evidence of visibility only. */
            readonly status: 'observed';
            /** Daemon identity reported by /info. */
            readonly id: string;
            /** Server release common to /version and /info. */
            readonly version: string;
            /** Oldest supported Engine protocol. */
            readonly minimumApi: string;
            /** Newest supported Engine protocol. */
            readonly maximumApi: string;
            /** Kernel family inside the Engine host, possibly a VM. */
            readonly os: string;
            /** Engine architecture, independent of the executor architecture. */
            readonly architecture: string;
            /** Engine's hierarchy, independent of local mount visibility. */
            readonly cgroupVersion: string | null;
            /** Engine's cgroup manager. */
            readonly cgroupDriver: string | null;
            /** Default container runtime. */
            readonly runtime: string | null;
            /** Raw reported runc revision, which can also indicate an unknown build. */
            readonly runcCommit: string | null;
            /** Raw security mechanisms, including the rootless marker when advertised. */
            readonly securityOptions: readonly string[] | null;
            /** Reported CPU share support, without any weight conversion claim. */
            readonly cpuShares: boolean | null;
            /** Reported memory controller support. */
            readonly memoryLimit: boolean | null;
            /** Reported swap accounting support. */
            readonly swapLimit: boolean | null;
          }
        | ({
            /** No usable Engine observation. */
            readonly status: 'unavailable';
            /** Last protocol stage attempted. */
            readonly stage: 'version' | 'info';
          } & (
            | {
                /** Transport or response validation failed. */
                readonly reason: 'socket' | 'invalid-response';
              }
            | {
                /** Engine returned an unsuccessful HTTP status. */
                readonly reason: 'http';
                /** Numeric response code. */
                readonly httpStatus: number;
              }
            | {
                /** The required API lies outside the advertised interval. */
                readonly reason: 'unsupported-api';
                /** Oldest advertised version. */
                readonly minimumApi: string;
                /** Newest advertised version. */
                readonly maximumApi: string;
              }
          ));
    };

type Observation = Extract<DockerNodeInspection, { host: string }>;
/** JSON object fields are consulted only when actually returned by the helper. */
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !/[\p{Cc}\p{Cs}]/u.test(value);
}

function strings(value: unknown): value is string[] | null {
  return value === null || (Array.isArray(value) && value.every(text));
}

function directory(value: unknown): value is Observation['state'] {
  if (!record(value)) {
    return false;
  }
  if (value.kind === 'directory') {
    return (
      typeof value.owned === 'boolean' &&
      typeof value.mode === 'number' &&
      Number.isInteger(value.mode) &&
      value.mode >= 0 &&
      value.mode <= 0o7777
    );
  }
  return (
    value.kind === 'missing' ||
    value.kind === 'symlink' ||
    value.kind === 'other' ||
    value.kind === 'unknown'
  );
}

/** Compare protocol components numerically, including multi-digit minor versions. */
function api(value: unknown): number {
  if (!text(value) || !/^\d+\.\d+$/.test(value)) {
    return NaN;
  }
  const [major, minor] = value.split('.').map(Number);
  return major === 1 ? Number(minor) : Number(major) < 1 ? -Infinity : Infinity;
}

/** Validate the projected Engine schema without interpreting unknown capability flags. */
function engine(value: unknown): value is Observation['engine'] {
  if (!record(value)) {
    return false;
  }
  if (value.status === 'unavailable') {
    if (value.stage !== 'version' && value.stage !== 'info') {
      return false;
    }
    switch (value.reason) {
      case 'socket':
      case 'invalid-response':
        return true;
      case 'http':
        return (
          typeof value.httpStatus === 'number' &&
          Number.isInteger(value.httpStatus) &&
          value.httpStatus >= 200 &&
          value.httpStatus < 600 &&
          value.httpStatus !== 200
        );
      case 'unsupported-api':
        return (
          value.stage === 'version' &&
          api(value.minimumApi) <= api(value.maximumApi) &&
          (api(value.minimumApi) > 47 || api(value.maximumApi) < 47)
        );
      default:
        return false;
    }
  }
  return (
    value.status === 'observed' &&
    text(value.id) &&
    text(value.version) &&
    api(value.minimumApi) <= 47 &&
    api(value.maximumApi) >= 47 &&
    text(value.os) &&
    text(value.architecture) &&
    strings(value.securityOptions) &&
    [value.cgroupDriver, value.cgroupVersion, value.runtime, value.runcCommit].every(
      (v) => v === null || text(v),
    ) &&
    [value.cpuShares, value.memoryLimit, value.swapLimit].every(
      (v) => v === null || typeof v === 'boolean',
    )
  );
}

/**
 * A successful read describes the node, never authorizes a subsequent operation.
 * The socket must serve a trusted Engine. Response attribution excludes servers
 * sending unsolicited responses, even though the probe rejects detectable queued data.
 * State inspection may return unknown on macOS when a search-only ancestor
 * permits traversal but cannot be opened for reading during the no-follow walk.
 * @beta
 */
export async function inspectDockerNode(
  input: DockerInspectionOptions,
): Promise<DockerNodeInspection> {
  const stateDirectory = nodePath(input, 'stateDirectory');
  const result = await dispatch(input, {
    operation: 'inspect',
    stateDirectory,
  });
  if (!record(result) || !text(result.python) || !/^\d+\.\d+\.\d+$/.test(result.python)) {
    throw new DockerTransportError();
  }
  const { python, host, architecture, controllers, state } = result;
  const [major, minor] = python.split('.').map(Number);
  const compatible = Number(major) > 3 || (major === 3 && Number(minor) >= 10);
  if (!compatible && result.status === 'unsupported-python') {
    return { python, status: result.status };
  }
  if (!compatible || Object.hasOwn(result, 'status')) {
    throw new DockerTransportError();
  }
  if (!text(host) || !text(architecture) || !strings(controllers) || !directory(state)) {
    throw new DockerTransportError();
  }
  if (!engine(result.engine)) {
    throw new DockerTransportError();
  }
  return { python, host, architecture, controllers, state, engine: result.engine };
}
