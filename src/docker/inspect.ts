/** Read-only Docker node observations, separate from resource configuration or preparation. */
import { engineSource } from './engine-source.js';
import { dispatch, DockerTransportError, nodePath } from './transport.js';
import type { DockerConnection } from './transport.js';

/** Caller-selected locations on the same node as the socket. @internal */
export interface DockerInspectionOptions extends DockerConnection {
  /** Private coordination directory for the provider. */
  readonly stateDirectory: string;
  /** Separate directory for node-local archives. */
  readonly archiveDirectory: string;
}

/** Metadata about an existing directory, or why it cannot be used as one. */
type Directory =
  | { readonly kind: 'directory'; readonly owned: boolean; readonly mode: number }
  | { readonly kind: 'missing' | 'symlink' | 'other' | 'unknown' | 'overlap' };

/** Observed Engine values. Null explicitly distinguishes absent fields from false. */
interface Engine {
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

/** Failure evidence without carrying daemon error bodies or proxy settings. */
type Unavailable = { readonly status: 'unavailable'; readonly stage: 'version' | 'info' } & (
  | { readonly reason: 'socket' | 'invalid-response' }
  | { readonly reason: 'http'; readonly httpStatus: number }
  | { readonly reason: 'unsupported-api'; readonly minimumApi: string; readonly maximumApi: string }
);

/** Node observations preceding any choice of runtime or workspace. @internal */
export type DockerNodeInspection =
  | { readonly python: string; readonly status: 'unsupported-python' }
  | {
      /** Interpreter running the helper. */
      readonly python: string;
      /** Executor kernel family, including Darwin for Desktop. */
      readonly host: string;
      /** Executor machine architecture. */
      readonly architecture: string;
      /** Host-visible unified controllers, null when unavailable. */
      readonly controllers: readonly string[] | null;
      /** Observed state path without a write test. */
      readonly state: Directory;
      /** Observed archive path without a write test. */
      readonly archives: Directory;
      /** Server evidence or the stage that failed. */
      readonly engine: Engine | Unavailable;
    };

const inspectSource =
  engineSource +
  String.raw`
def directory(path):
    try:
        entry = os.lstat(path)
        if stat.S_ISLNK(entry.st_mode):
            return dict(kind='symlink')
        if not stat.S_ISDIR(entry.st_mode):
            return dict(kind='other')
        return dict(kind='directory', owned=entry.st_uid == os.geteuid(),
                    mode=stat.S_IMODE(entry.st_mode))
    except FileNotFoundError:
        return dict(kind='missing')
    except OSError:
        return dict(kind='unknown')

def controllers():
    # A VM's cgroups cannot be inferred from the Mac running the helper.
    if sys.platform == 'linux':
        try:
            with open('/sys/fs/cgroup/cgroup.controllers', encoding='ascii') as file:
                return file.read().split()
        except (OSError, UnicodeError):
            pass
    return None

state, archives = request['stateDirectory'], request['archiveDirectory']
left, right = directory(state), directory(archives)
if left['kind'] == right['kind'] == 'directory':
    paths = [os.path.realpath(path) for path in (state, archives)]
    if os.path.commonpath(paths) in paths or os.path.samefile(state, archives):
        left = right = dict(kind='overlap')
host = os.uname()
reply(dict(python=python, host=host.sysname, architecture=host.machine,
           controllers=controllers(), state=left, archives=right, engine=inspect_engine()))
`;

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

function directory(value: unknown): value is Directory {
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
    value.kind === 'unknown' ||
    value.kind === 'overlap'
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
function engine(value: unknown): value is Engine | Unavailable {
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
          value.httpStatus >= 100 &&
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

/** A successful read describes the node, never authorizes a subsequent operation. @internal */
export async function inspectDockerNode(
  input: DockerInspectionOptions,
): Promise<DockerNodeInspection> {
  const stateDirectory = nodePath(input, 'stateDirectory');
  const archiveDirectory = nodePath(input, 'archiveDirectory');
  if (
    (stateDirectory + '/').startsWith(archiveDirectory + '/') ||
    (archiveDirectory + '/').startsWith(stateDirectory + '/')
  ) {
    throw new TypeError('Overlapping Docker directories');
  }
  const result = await dispatch(input, inspectSource, {
    operation: 'inspect',
    stateDirectory,
    archiveDirectory,
  });
  if (!record(result) || !text(result.python) || !/^\d+\.\d+\.\d+$/.test(result.python)) {
    throw new DockerTransportError();
  }
  const { python, host, architecture, controllers, state, archives } = result;
  const [major, minor] = python.split('.').map(Number);
  const compatible = Number(major) > 3 || (major === 3 && Number(minor) >= 12);
  if (!compatible && result.status === 'unsupported-python') {
    return { python, status: result.status };
  }
  if (!compatible || Object.hasOwn(result, 'status')) {
    throw new DockerTransportError();
  }
  if (
    !text(host) ||
    !text(architecture) ||
    !strings(controllers) ||
    !directory(state) ||
    !directory(archives)
  ) {
    throw new DockerTransportError();
  }
  if (!engine(result.engine)) {
    throw new DockerTransportError();
  }
  return { python, host, architecture, controllers, state, archives, engine: result.engine };
}
