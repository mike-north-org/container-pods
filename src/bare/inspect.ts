/** Observe bare-node prerequisites without choosing or preparing them. */
import type { Exec } from '../exec.js';
import { barePythonSupported } from './command.js';
import { exclusiveRename } from './filesystem-source.js';
import { normalizeBarePath } from './path.js';

/** A requirement and the evidence observed for it. */
export interface BareObservation<T> {
  /** Whether the requirement is met, absent, or cannot be supported. */
  readonly status: 'ok' | 'missing' | 'unsupported';
  /** The observed value, or null when it could not be observed. */
  readonly value: T;
}

/** Observations of the supplied bare node configuration. */
export interface BareInspection {
  /** Node operating system as reported by the interpreter or shell. */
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
  readonly cleanup: BareObservation<string | null>;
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
cleanup_error = None
if root_status == 'ok' and system in ('darwin', 'linux') and ${barePythonSupported}:
    source = '.container-pods-inspect-' + str(uuid.uuid4())
    occupied = source + '-occupied'
    target = source + '-renamed'
    root_fd = None
    identities = {}
    rename_attempted = False
    try:
        root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
        pinned = os.fstat(root_fd)
        if not stat.S_ISDIR(pinned.st_mode):
            raise ValueError('root is not a directory')
        owner_uid = pinned.st_uid
        owned = owner_uid == effective_uid
        os.listdir(root_fd)
        os.mkdir(source, dir_fd=root_fd)
        cleanup_error = source
        info = os.stat(source, dir_fd=root_fd, follow_symlinks=False)
        identities[source] = (info.st_dev, info.st_ino)
        cleanup_error = None
        os.mkdir(occupied, dir_fd=root_fd)
        cleanup_error = occupied
        info = os.stat(occupied, dir_fd=root_fd, follow_symlinks=False)
        identities[occupied] = (info.st_dev, info.st_ino)
        cleanup_error = None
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
        rename = False if rename_attempted else None
    finally:
        if root_fd is not None:
            for name, identity in identities.items():
                try:
                    info = os.stat(name, dir_fd=root_fd, follow_symlinks=False)
                    if (info.st_dev, info.st_ino) == identity:
                        os.rmdir(name, dir_fd=root_fd)
                    else:
                        rename = False
                        cleanup_error = name
                except FileNotFoundError:
                    pass
                except OSError:
                    rename = False
                    cleanup_error = name
            os.close(root_fd)
print('bare-inspect-v1:' + json.dumps({
    'os': {'status': 'ok' if system in ('darwin', 'linux') else 'unsupported', 'value': system},
    'python': {'status': 'ok' if ${barePythonSupported} else 'unsupported', 'value': {'path': python, 'version': version}},
    'root': {'status': root_status, 'value': {'path': root, 'exists': exists, 'absolute': absolute, 'directory': directory, 'owned': owned}},
    'ownership': {'status': 'ok' if owner_uid is not None else 'unsupported', 'value': {'ownerUid': owner_uid, 'effectiveUid': effective_uid, 'owned': owned}},
    'rename': {'status': 'ok' if rename else 'unsupported', 'value': rename},
    'cleanup': {'status': 'ok' if cleanup_error is None else 'unsupported', 'value': cleanup_error},
}))
`;

/**
 * Inspect the selected node. The rename check creates two uniquely named empty
 * directories under root and removes them afterward. Cleanup failures are
 * reported; interruption can leave entries behind. Transport errors reject.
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
  const result = await exec({
    command: '/bin/sh',
    args: [
      '-c',
      `if command -v "$1" >/dev/null 2>&1; then output=$("$1" -I -S -B -c "$3" "$1" "$2"); status=$?; if [ "$status" = 0 ]; then case "$output" in 'bare-inspect-v1:'*) printf '%s\n' "$output"; exit 0;; esac; fi; printf 'bare-inspect-fallback-v1:unsupported\n'; else printf 'bare-inspect-fallback-v1:missing\n'; fi
system=$(uname -s)
printf '%s\n' "$system"
printf 'uid:%s\n' "$(id -u)"
if [ "$system" = Darwin ]; then info=$(stat -L -f '%u %HT' "$2" 2>&1); else info=$(stat -L -c '%u %F' "$2" 2>&1); fi
if [ "$?" = 0 ]; then printf 'stat:%s\n' "$info"; else case "$info" in *': No such file or directory'|*': Not a directory') printf 'absent\n';; *) printf 'unknown\n';; esac; fi
exit 0`,
      'inspect',
      safePython ?? '',
      safeRoot ?? '',
      probe,
    ],
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
  });
  if (
    result.exitCode === 0 &&
    result.signal === null &&
    /^bare-inspect-fallback-v1:(?:missing|unsupported)\n[^\n]*\nuid:\d*\n(?:stat:\d+ [^\n]+|absent|unknown)\n$/.test(
      result.stdout,
    )
  ) {
    const lines = result.stdout.split('\n');
    const os = lines[1]?.toLowerCase() ?? '';
    const statLine = lines.find((line) => line.startsWith('stat:'));
    const parsed = /^stat:(\d+) (.+)$/.exec(statLine ?? '');
    const uidLine = /^uid:(\d+)$/.exec(lines.find((line) => line.startsWith('uid:')) ?? '');
    const ownerUid = parsed?.[1] === undefined ? null : Number(parsed[1]);
    const effectiveUid = uidLine?.[1] === undefined ? null : Number(uidLine[1]);
    const exists =
      safeRoot === null ? null : parsed ? true : lines.includes('absent') ? false : null;
    const directory =
      safeRoot === null
        ? null
        : parsed
          ? parsed[2]?.toLowerCase() === 'directory'
          : exists === false
            ? false
            : null;
    const owned =
      safeRoot === null
        ? null
        : ownerUid === null || effectiveUid === null
          ? exists === false
            ? false
            : null
          : ownerUid === effectiveUid;
    const absolute = root.startsWith('/');
    const report: BareInspection = {
      os: { status: os === 'darwin' || os === 'linux' ? 'ok' : 'unsupported', value: os },
      python: {
        status:
          safePython === null
            ? 'unsupported'
            : lines[0] === 'bare-inspect-fallback-v1:missing'
              ? 'missing'
              : 'unsupported',
        value: { path: python, version: null },
      },
      root: {
        status:
          safeRoot === null
            ? 'unsupported'
            : exists === false
              ? 'missing'
              : absolute && directory
                ? 'ok'
                : 'unsupported',
        value: { path: root, exists, absolute, directory, owned },
      },
      rename: { status: 'unsupported', value: null },
      ownership: {
        status: ownerUid === null ? 'unsupported' : 'ok',
        value: { ownerUid, effectiveUid, owned },
      },
      cleanup: { status: 'ok', value: null },
    };
    return report;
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
        status: safePython === null ? 'unsupported' : receipt.python.status,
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
      rename:
        safeRoot === null || safePython === null
          ? { status: 'unsupported', value: null }
          : receipt.rename,
    };
  } catch {
    return {
      os: { status: 'unsupported', value: null },
      python: { status: 'unsupported', value: { path: python, version: null } },
      root: {
        status: 'unsupported',
        value: {
          path: root,
          exists: null,
          absolute: root.startsWith('/'),
          directory: null,
          owned: null,
        },
      },
      rename: { status: 'unsupported', value: null },
      ownership: {
        status: 'unsupported',
        value: { ownerUid: null, effectiveUid: null, owned: null },
      },
      cleanup: { status: 'unsupported', value: null },
    };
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
      ['ok', 'missing', 'unsupported'].includes(String(item.status)) && Object.hasOwn(item, 'value')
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
  if (record.cleanup.value !== null && typeof record.cleanup.value !== 'string') return false;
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
