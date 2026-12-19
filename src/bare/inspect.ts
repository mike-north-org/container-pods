/** Observe bare-node prerequisites without choosing or preparing them. */
import type { Exec } from '../exec.js';
import { barePythonSupported } from './command.js';
import { exclusiveRename } from './filesystem-source.js';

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
  /** Whether a no-replace rename was verified under the root. */
  readonly rename: BareObservation<boolean | null>;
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

/** Python probe uses one private file and verifies both refusal and publication. */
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
try:
    info = os.stat(root)
    exists, directory, owned = True, stat.S_ISDIR(info.st_mode), info.st_uid == os.geteuid()
except FileNotFoundError:
    exists, directory, owned = False, False, False
except OSError:
    exists, directory, owned = None, None, None
root_status = 'missing' if exists is False else ('ok' if absolute and directory and owned else 'unsupported')
rename = None
if root_status == 'ok' and system in ('darwin', 'linux') and ${barePythonSupported}:
    source = os.path.join(root, '.container-pods-inspect-' + str(uuid.uuid4()))
    target = source + '-renamed'
    created = False
    moved = False
    linked = False
    try:
        fd = os.open(source, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        created = True
        os.close(fd)
        os.link(source, target)
        linked = True
        try:
            exclusive_rename(source, target)
        except OSError as error:
            if error.errno != errno.EEXIST:
                raise
        else:
            raise ValueError('rename replaced an existing destination')
        os.unlink(target)
        linked = False
        exclusive_rename(source, target)
        moved = True
        rename = True
    except (OSError, AttributeError, ValueError):
        rename = False
    finally:
        if linked:
            os.unlink(target)
        if created:
            os.unlink(target if moved else source)
print(json.dumps({
    'os': {'status': 'ok' if system in ('darwin', 'linux') else 'unsupported', 'value': system},
    'python': {'status': 'ok' if ${barePythonSupported} else 'unsupported', 'value': {'path': python, 'version': version}},
    'root': {'status': root_status, 'value': {'path': root, 'exists': exists, 'absolute': absolute, 'directory': directory, 'owned': owned}},
    'rename': {'status': 'ok' if rename else 'unsupported', 'value': rename},
}))
`;

/**
 * Inspect the selected node. The rename check temporarily creates one uniquely
 * named file under root and removes it after the check. Transport errors reject.
 */
export async function inspectBareNode(options: BareInspectOptions): Promise<BareInspection> {
  const { exec, python, root } = options;
  const result = await exec({
    command: '/bin/sh',
    args: [
      '-c',
      `if command -v "$1" >/dev/null 2>&1; then output=$("$1" -I -S -B -c "$3" "$1" "$2"); status=$?; if [ "$status" = 0 ]; then case "$output" in '{"os": '*) printf '%s\n' "$output"; exit 0;; esac; fi; printf 'unsupported\n'; else printf 'missing\n'; fi; system=$(uname -s); printf '%s\n' "$system"; test -e "$2" && printf 'exists\n'; test -d "$2" && printf 'directory\n'; if [ "$system" = Darwin ]; then owner=$(stat -f %u "$2" 2>/dev/null); else owner=$(stat -c %u "$2" 2>/dev/null); fi; [ -n "$owner" ] && [ "$owner" = "$(id -u)" ] && printf 'owned\n'; exit 0`,
      'inspect',
      python,
      root,
      probe,
    ],
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
  });
  if (result.stdout.startsWith('missing\n') || result.stdout.startsWith('unsupported\n')) {
    const lines = result.stdout.split('\n');
    const os = lines[1]?.toLowerCase() ?? '';
    const exists = lines.includes('exists');
    const directory = lines.includes('directory');
    const owned = lines.includes('owned');
    const absolute = root.startsWith('/');
    return {
      os: { status: os === 'darwin' || os === 'linux' ? 'ok' : 'unsupported', value: os },
      python: {
        status: lines[0] === 'missing' ? 'missing' : 'unsupported',
        value: { path: python, version: null },
      },
      root: {
        status: !exists ? 'missing' : absolute && directory && owned ? 'ok' : 'unsupported',
        value: { path: root, exists, absolute, directory, owned },
      },
      rename: { status: 'unsupported', value: null },
    };
  }
  try {
    return JSON.parse(result.stdout) as BareInspection;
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
    };
  }
}
