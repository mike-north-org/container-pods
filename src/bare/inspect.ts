/** Observe bare-node prerequisites without choosing or preparing them. */
import type { Exec } from '../exec.js';
import { barePythonSupported } from './command.js';
import { exclusiveControlFile, exclusiveRename } from './filesystem-source.js';
import { normalizeBarePath } from './path.js';

/** A requirement and the evidence observed for it. */
export interface BareObservation<T> {
  /** Whether the requirement is met, absent, unsupported, or not observed. */
  readonly status: 'ok' | 'missing' | 'unsupported' | 'unknown';
  /** Why an observation could not be made. */
  readonly reason?: string;
  /** The observed value, or null when it could not be observed. */
  readonly value: T;
}

/** Observations of the supplied bare node configuration. */
export interface BareInspection {
  /** Node operating system as reported by the interpreter. */
  readonly os: BareObservation<string | null>;
  /** Caller-supplied interpreter and its version, if observed. */
  readonly python: BareObservation<{ path: string; version: string | null }>;
  /** Root identity and properties observed on the node. */
  readonly root: BareObservation<{
    path: string;
    exists: boolean | null;
    absolute: boolean;
    directory: boolean | null;
    owned: boolean | null;
  }>;
  /** Owner and effective user IDs are observations, not driver prerequisites. */
  readonly ownership: BareObservation<{
    ownerUid: number | null;
    effectiveUid: number | null;
    owned: boolean | null;
  }>;
  /** Whether a no-replace rename was verified under the root. */
  readonly rename: BareObservation<boolean | null>;
  /** Cleanup failures leave the named probe entries for inspection. */
  readonly cleanup: BareObservation<readonly string[]>;
}

/** Caller-selected node executor, interpreter, and root. */
export interface BareInspectOptions {
  /** Transport for node commands. */
  readonly exec: Exec;
  /** Interpreter to inspect. */
  readonly python: string;
  /** Root to inspect. */
  readonly root: string;
}

/** Probe directory publication and refusal through a pinned root. */
const probe =
  String.raw`
import errno, json, os, stat, sys, uuid
` +
  exclusiveControlFile +
  exclusiveRename +
  String.raw`
python, root = sys.argv[1:]
version = '.'.join(map(str, sys.version_info[:3]))
system = sys.platform
absolute = os.path.isabs(root)
owner_uid = None
effective_uid = os.geteuid()
try:
    info = os.stat(root)
    owner_uid = info.st_uid
    exists, directory, owned = True, stat.S_ISDIR(info.st_mode), owner_uid == effective_uid
except (FileNotFoundError, NotADirectoryError):
    exists, directory, owned = False, False, False
except OSError:
    exists, directory, owned = None, None, None
root_status = 'missing' if exists is False else ('ok' if absolute and directory else 'unsupported')
rename = None
cleanup_errors = []
pending_identity = None
pinned_identity = None
if root_status == 'ok' and system in ('darwin', 'linux') and ${barePythonSupported}:
    source = '.container-pods-inspect-' + str(uuid.uuid4())
    occupied = source + '-occupied'
    target = source + '-renamed'
    lock_name = source + '-lock'
    root_fd = None
    identities = {}
    rename_attempted = False
    lock_created = False
    try:
        require_root(root)
        root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
        pinned = os.fstat(root_fd)
        pinned_identity = (pinned.st_dev, pinned.st_ino)
        if not stat.S_ISDIR(pinned.st_mode):
            raise ValueError('root is not a directory')
        owner_uid = pinned.st_uid
        owned = owner_uid == effective_uid
        root_entries(root_fd)
        pending_identity = lock_name
        write_exclusive(lock_name, b'', root_fd)
        lock_created = True
        info = os.stat(lock_name, dir_fd=root_fd, follow_symlinks=False)
        identities[lock_name] = (info.st_dev, info.st_ino)
        pending_identity = None
        make_stage(source, root_fd)
        pending_identity = source
        info = os.stat(source, dir_fd=root_fd, follow_symlinks=False)
        identities[source] = (info.st_dev, info.st_ino)
        pending_identity = None
        make_stage(occupied, root_fd)
        pending_identity = occupied
        info = os.stat(occupied, dir_fd=root_fd, follow_symlinks=False)
        identities[occupied] = (info.st_dev, info.st_ino)
        pending_identity = None
        rename_attempted = True
        try:
            exclusive_rename(source, occupied, root_fd)
        except OSError as error:
            if error.errno != errno.EEXIST:
                raise
        else:
            identities[occupied] = identities.pop(source)
            raise ValueError('rename replaced an existing destination')
        exclusive_rename(source, target, root_fd)
        identities[target] = identities.pop(source)
        rename = True
    except (OSError, AttributeError, ImportError, ValueError):
        if not lock_created:
            root_status = 'unsupported'
        rename = False if rename_attempted else None
    finally:
        if root_fd is not None:
            if pending_identity is not None:
                try:
                    os.stat(pending_identity, dir_fd=root_fd, follow_symlinks=False)
                except FileNotFoundError:
                    pass
                except OSError:
                    cleanup_errors.append(pending_identity)
                else:
                    cleanup_errors.append(pending_identity)
            for name, identity in identities.items():
                try:
                    info = os.stat(name, dir_fd=root_fd, follow_symlinks=False)
                    if (info.st_dev, info.st_ino) == identity:
                        if stat.S_ISDIR(info.st_mode):
                            os.rmdir(name, dir_fd=root_fd)
                        else:
                            os.unlink(name, dir_fd=root_fd)
                    else:
                        cleanup_errors.append(name)
                except FileNotFoundError:
                    pass
                except OSError:
                    cleanup_errors.append(name)
            os.close(root_fd)
if pinned_identity is not None:
    try:
        current = os.stat(root)
        owner_uid = current.st_uid
        exists, directory, owned = True, stat.S_ISDIR(current.st_mode), owner_uid == effective_uid
        if (current.st_dev, current.st_ino) != pinned_identity:
            root_status = 'unsupported'
            rename = None
    except (FileNotFoundError, NotADirectoryError):
        exists, directory, owned = False, False, False
        owner_uid = None
        root_status = 'missing'
        rename = None
    except OSError:
        exists, directory, owned = None, None, None
        owner_uid = None
        root_status = 'unsupported'
        rename = None
print('bare-inspect-v1:' + json.dumps({
    'os': {'status': 'ok' if system in ('darwin', 'linux') else 'unsupported', 'value': system},
    'python': {'status': 'ok' if ${barePythonSupported} else 'unsupported', 'value': {'path': python, 'version': version}},
    'root': {'status': root_status, 'value': {'path': root, 'exists': exists, 'absolute': absolute, 'directory': directory, 'owned': owned}},
    'ownership': {'status': 'ok' if owner_uid is not None else 'unsupported', 'value': {'ownerUid': owner_uid, 'effectiveUid': effective_uid, 'owned': owned}},
    'rename': {'status': 'unknown' if rename is None else ('ok' if rename else 'unsupported'), 'value': rename, **({'reason': 'Directory rename was not verified for the current root'} if rename is None else {})},
    'cleanup': {'status': 'ok' if not cleanup_errors else 'unsupported', 'value': cleanup_errors},
}))
`;

/**
 * Inspect the selected node. The probe creates one unique lock file and two
 * unique empty directories under root, then removes them. Cleanup reports
 * residual entries; interruption can leave entries behind. Transport errors reject.
 */
export async function inspectBareNode(options: BareInspectOptions): Promise<BareInspection> {
  const { exec, python, root } = options;
  /** Invalid caller paths must never reach the executor, including as arguments. */
  function normalized(path: string): string | null {
    try {
      return normalizeBarePath(path);
    } catch {
      return null;
    }
  }
  const safePython = normalized(python);
  const safeRoot = normalized(root);
  const unavailable = (status: 'missing' | 'unsupported', reason: string): BareInspection => ({
    os: { status: 'unknown', value: null, reason },
    python: { status, value: { path: python, version: null }, reason },
    root: {
      status: safeRoot === null ? 'unsupported' : 'unknown',
      value: {
        path: root,
        exists: null,
        absolute: root.startsWith('/'),
        directory: null,
        owned: null,
      },
      reason,
    },
    ownership: {
      status: 'unknown',
      value: { ownerUid: null, effectiveUid: null, owned: null },
      reason,
    },
    rename: { status: 'unknown', value: null, reason },
    cleanup: { status: 'unknown', value: [], reason },
  });
  if (safePython === null) return unavailable('unsupported', 'Invalid interpreter path');
  let result;
  try {
    result = await exec({
      command: safePython,
      args: ['-I', '-S', '-B', '-c', probe, safePython, safeRoot ?? ''],
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    });
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      'syscall' in error &&
      typeof error.syscall === 'string' &&
      error.syscall.startsWith('spawn ')
    ) {
      if (error.code === 'ENOENT') return unavailable('missing', 'Interpreter not found');
      if (error.code === 'EACCES')
        return unavailable('unsupported', 'Interpreter cannot be executed');
    }
    throw error;
  }
  try {
    if (result.exitCode !== 0 || result.signal !== null) throw new Error('Incomplete receipt');
    if (!result.stdout.startsWith('bare-inspect-v1:')) throw new Error('Unframed receipt');
    const receipt: unknown = JSON.parse(result.stdout.slice('bare-inspect-v1:'.length));
    if (!isBareInspection(receipt)) throw new Error('Invalid receipt');
    return {
      ...receipt,
      python: {
        ...receipt.python,
        status: receipt.python.status,
        value: { ...receipt.python.value, path: python },
      },
      root: {
        ...receipt.root,
        status: safeRoot === null ? 'unsupported' : receipt.root.status,
        value: {
          ...receipt.root.value,
          path: root,
          absolute: root.startsWith('/'),
          ...(safeRoot === null ? { exists: null, directory: null, owned: null } : {}),
        },
      },
      ownership:
        safeRoot === null
          ? {
              status: 'unsupported',
              value: {
                ownerUid: null,
                effectiveUid: receipt.ownership.value.effectiveUid,
                owned: null,
              },
            }
          : receipt.ownership,
      rename: safeRoot === null ? { status: 'unsupported', value: null } : receipt.rename,
    };
  } catch {
    return unavailable('unsupported', 'Interpreter did not produce a valid inspection receipt');
  }
}

/** Accept only complete receipts before exposing executor output as observations. */
function isBareInspection(value: unknown): value is BareInspection {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const observation = (entry: unknown): entry is { status: string; value: unknown } => {
    if (typeof entry !== 'object' || entry === null) return false;
    const item = entry as Record<string, unknown>;
    return (
      typeof item.status === 'string' &&
      ['ok', 'missing', 'unsupported', 'unknown'].includes(item.status) &&
      Object.hasOwn(item, 'value') &&
      (item.status !== 'unknown' || (typeof item.reason === 'string' && item.reason.length > 0))
    );
  };
  if (
    !observation(record.os) ||
    !observation(record.python) ||
    !observation(record.root) ||
    !observation(record.rename) ||
    !observation(record.ownership) ||
    !observation(record.cleanup)
  )
    return false;
  if (record.os.value !== null && typeof record.os.value !== 'string') return false;
  if (record.rename.value !== null && typeof record.rename.value !== 'boolean') return false;
  if (record.rename.status === 'ok' && record.rename.value !== true) return false;
  if (record.rename.status !== 'ok' && record.rename.value === true) return false;
  if (
    !Array.isArray(record.cleanup.value) ||
    !record.cleanup.value.every((entry: unknown) => typeof entry === 'string')
  )
    return false;
  const p = record.python.value;
  const r = record.root.value;
  if (typeof p !== 'object' || p === null || typeof r !== 'object' || r === null) return false;
  const py = p as Record<string, unknown>;
  const rt = r as Record<string, unknown>;
  if (typeof record.ownership.value !== 'object' || record.ownership.value === null) return false;
  const owner = record.ownership.value as Record<string, unknown>;
  const nullableBoolean = (x: unknown) => x === null || typeof x === 'boolean';
  const nullableUid = (x: unknown) =>
    x === null || (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0);
  if (record.os.status === 'ok' && record.os.value !== 'darwin' && record.os.value !== 'linux')
    return false;
  if (record.os.status === 'unknown' && record.os.value !== null) return false;
  if (record.os.status === 'missing') return false;
  if (
    record.root.status === 'ok' &&
    (rt.exists !== true || rt.absolute !== true || rt.directory !== true)
  )
    return false;
  if (record.root.status === 'missing' && rt.exists !== false) return false;
  if (record.root.status === 'missing' && (rt.directory !== false || rt.owned !== false))
    return false;
  if (
    record.root.status === 'unknown' &&
    (rt.exists !== null || rt.directory !== null || rt.owned !== null)
  )
    return false;
  if (record.python.status === 'ok') {
    if (typeof py.version !== 'string') return false;
    const version = /^(\d+)\.(\d+)\.\d+$/.exec(py.version);
    if (!version || Number(version[1]) < 3 || (Number(version[1]) === 3 && Number(version[2]) < 12))
      return false;
  }
  if (record.python.status === 'missing' && py.version !== null) return false;
  if (record.python.status === 'unknown' && py.version !== null) return false;
  if (record.python.status === 'unsupported' && typeof py.version === 'string') {
    const version = /^(\d+)\.(\d+)\.\d+$/.exec(py.version);
    if (
      !version ||
      Number(version[1]) > 3 ||
      (Number(version[1]) === 3 && Number(version[2]) >= 12)
    )
      return false;
  }
  if (record.rename.status === 'unknown' && record.rename.value !== null) return false;
  if (record.rename.status === 'missing') return false;
  if (record.cleanup.status === 'ok' && record.cleanup.value.length !== 0) return false;
  if (record.cleanup.status === 'unsupported' && record.cleanup.value.length === 0) return false;
  if (record.cleanup.status === 'unknown' && record.cleanup.value.length !== 0) return false;
  if (record.cleanup.status === 'missing') return false;
  if (record.ownership.status === 'missing') return false;
  if (
    record.ownership.status === 'unknown' &&
    (owner.ownerUid !== null || owner.effectiveUid !== null || owner.owned !== null)
  )
    return false;
  if (
    record.ownership.status === 'ok' &&
    (typeof owner.ownerUid !== 'number' ||
      typeof owner.effectiveUid !== 'number' ||
      owner.owned !== (owner.ownerUid === owner.effectiveUid))
  )
    return false;
  return (
    typeof py.path === 'string' &&
    (py.version === null || typeof py.version === 'string') &&
    typeof rt.path === 'string' &&
    typeof rt.absolute === 'boolean' &&
    nullableBoolean(rt.exists) &&
    nullableBoolean(rt.directory) &&
    nullableBoolean(rt.owned) &&
    nullableUid(owner.ownerUid) &&
    nullableUid(owner.effectiveUid) &&
    nullableBoolean(owner.owned)
  );
}
