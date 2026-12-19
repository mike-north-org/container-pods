/** Observe bare-node prerequisites without choosing or preparing them. */
import type { Exec } from '../exec.js';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { createBareLinuxDriver, createBareMacosDriver } from '../bare-driver.js';
import { barePythonSupported } from './command.js';
import { BareJournalError, BareLockError } from './error.js';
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
  /** Result of the driver's create and remove lifecycle, or its failure. */
  readonly rename: BareObservation<
    boolean | { name: string; message: string; podName: string; path?: string } | null
  >;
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

/** Observe the selected interpreter and root without changing either. */
const probe = String.raw`
import json, os, stat, sys

python, root = sys.argv[1:]
version = '.'.join(map(str, sys.version_info[:3]))
system = sys.platform
absolute = os.path.isabs(root)
owner_uid = None
device = None
inode = None
effective_uid = os.geteuid()
try:
    info = os.stat(root)
    owner_uid, device, inode = info.st_uid, info.st_dev, info.st_ino
    exists, directory = True, stat.S_ISDIR(info.st_mode)
except (FileNotFoundError, NotADirectoryError):
    exists, directory = False, False
except OSError:
    exists, directory = None, None
print('bare-inspect-v2:' + json.dumps({
    'python': python, 'root': root, 'os': system, 'version': version,
    'supported': ${barePythonSupported}, 'exists': exists, 'absolute': absolute,
    'directory': directory, 'ownerUid': owner_uid, 'effectiveUid': effective_uid,
    'device': device, 'inode': inode,
}))
`;

/**
 * Inspect the node by creating and removing a 63-character throwaway pod name
 * beginning `inspect-` with a UUID, using an empty image under root. The root
 * and its target must remain stable; changed identity prevents safe cleanup.
 * Cleanup reports residual entries; interruption can leave entries behind.
 * Transport errors reject.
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
  const unavailable = (
    status: 'missing' | 'unsupported' | 'unknown',
    reason: string,
  ): BareInspection => ({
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
  const classifyLaunch = async (): Promise<BareInspection> => {
    try {
      const stat = await exec({
        command: '/usr/bin/stat',
        args: ['-L', safePython],
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      });
      if (stat.exitCode === 0 && stat.signal === null)
        return unavailable('unsupported', 'Interpreter exists but cannot be executed');
      if (
        stat.signal === null &&
        /(?:No such file or directory|Not a directory)\s*$/.test(stat.stderr)
      )
        return unavailable('missing', 'Interpreter not found');
      return unavailable('unknown', 'Interpreter path could not be observed');
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT' &&
        'syscall' in error &&
        typeof error.syscall === 'string' &&
        error.syscall.startsWith('spawn')
      )
        return unavailable('unknown', 'Path observation command unavailable');
      throw error;
    }
  };
  let result;
  let observed: BareInspection;
  let rootIdentity: [number, number] | undefined;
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
      (error.syscall === 'spawn' || error.syscall.startsWith('spawn '))
    ) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EACCES') {
        return classifyLaunch();
      }
    }
    throw error;
  }
  if (result.exitCode === 127 && result.signal === null) return classifyLaunch();
  try {
    if (result.exitCode !== 0 || result.signal !== null) throw new Error('Incomplete receipt');
    if (!result.stdout.startsWith('bare-inspect-v2:')) throw new Error('Unframed receipt');
    const facts: unknown = JSON.parse(result.stdout.slice('bare-inspect-v2:'.length));
    if (!isFacts(facts) || facts.python !== safePython || facts.root !== (safeRoot ?? ''))
      throw new Error('Invalid receipt');
    const owned =
      facts.ownerUid === null
        ? facts.exists === false
          ? false
          : null
        : facts.ownerUid === facts.effectiveUid;
    const rootStatus =
      safeRoot === null
        ? 'unsupported'
        : facts.exists === false
          ? 'missing'
          : facts.absolute && facts.directory
            ? 'ok'
            : 'unsupported';
    const reason = 'Lifecycle was not checked';
    observed = {
      os: {
        status: facts.os === 'darwin' || facts.os === 'linux' ? 'ok' : 'unsupported',
        value: facts.os,
      },
      python: {
        status: facts.supported ? 'ok' : 'unsupported',
        value: { path: python, version: facts.version },
      },
      root: {
        status: rootStatus,
        value: {
          path: root,
          exists: safeRoot === null ? null : facts.exists,
          absolute: root.startsWith('/'),
          directory: safeRoot === null ? null : facts.directory,
          owned: safeRoot === null ? null : owned,
        },
      },
      ownership: {
        status: safeRoot !== null && facts.ownerUid !== null ? 'ok' : 'unsupported',
        value: {
          ownerUid: safeRoot === null ? null : facts.ownerUid,
          effectiveUid: facts.effectiveUid,
          owned: safeRoot === null ? null : owned,
        },
      },
      rename: { status: 'unknown', value: null, reason },
      cleanup: { status: 'ok', value: [] },
    };
    if (facts.device !== null && facts.inode !== null) rootIdentity = [facts.device, facts.inode];
  } catch {
    return unavailable('unsupported', 'Interpreter did not produce a valid inspection receipt');
  }
  if (
    observed.os.status !== 'ok' ||
    observed.python.status !== 'ok' ||
    observed.root.status !== 'ok' ||
    safeRoot === null ||
    rootIdentity === undefined
  )
    return observed;
  return inspectLifecycle(exec, safePython, safeRoot, observed, rootIdentity);
}

/** Exercise the same public lifecycle the caller will use, with an empty temporary image. */
async function inspectLifecycle(
  exec: Exec,
  python: string,
  root: string,
  observed: BareInspection,
  rootIdentity: [number, number],
): Promise<BareInspection> {
  const name = ('inspect-' + randomUUID()).padEnd(63, 'x');
  const image = posix.join(root, `.container-pods-${name}.image`);
  let identity: number[] | undefined;
  const guardedExec: Exec = (request) => {
    if (!identity || !['create', 'remove'].includes(request.args?.[5] ?? '')) return exec(request);
    const args = [...(request.args ?? [])];
    const source = args[4];
    if (source === undefined) throw new Error('Missing lifecycle helper');
    const boundary = '\nexec(';
    const index = source.lastIndexOf(boundary);
    if (index < 0) throw new Error('Invalid lifecycle helper');
    const guard = `\nimport os\n_probe_root = os.stat(${JSON.stringify(root)})\nif (_probe_root.st_dev, _probe_root.st_ino) != (${String(identity[0])}, ${String(identity[1])}): raise ValueError('Probe root identity changed')`;
    args[4] = source.slice(0, index) + guard + source.slice(index);
    return exec({ ...request, args });
  };
  const driver = (observed.os.value === 'darwin' ? createBareMacosDriver : createBareLinuxDriver)({
    exec: guardedExec,
    python,
    root,
    startFence: () => true,
  });
  const run = (source: string, operands: readonly string[]) =>
    exec({
      command: python,
      args: ['-I', '-S', '-B', '-c', source, ...operands],
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    });
  let imageCreated = false;
  let failure: unknown;
  const made = await run(
    'import json, os, sys\nr,n,p=sys.argv[1:4]\ns=os.stat(r)\nif (s.st_dev,s.st_ino)!=(int(sys.argv[4]),int(sys.argv[5])): raise ValueError("Probe root identity changed")\nif any(x == n or x.startswith(".container-pods-"+n+".") for x in os.listdir(r)): raise FileExistsError("Probe namespace occupied")\nos.mkdir(p, 0o700)\ni=os.lstat(p)\nprint(json.dumps([s.st_dev,s.st_ino,i.st_dev,i.st_ino]))',
    [root, name, image, ...rootIdentity.map(String)],
  );
  try {
    if (made.exitCode !== 0 || made.signal !== null)
      throw new Error('Could not create inspection image');
    const raw: unknown = JSON.parse(made.stdout);
    if (
      !Array.isArray(raw) ||
      raw.length !== 4 ||
      !raw.every((part: unknown) => typeof part === 'number' && Number.isSafeInteger(part))
    )
      throw new Error('Could not create inspection image');
    identity = raw as number[];
    imageCreated = true;
    await driver.create(image, name);
    await driver.remove(name);
  } catch (error) {
    failure = error;
  }
  const leftovers: string[] = [];
  let cleanupReason: string | undefined;
  if (imageCreated && identity !== undefined) {
    try {
      const cleanup = await run(
        'import os, sys\nr,p,rd,ri,d,i=sys.argv[1:]\na=os.stat(r)\nb=os.lstat(p)\nif (a.st_dev,a.st_ino,b.st_dev,b.st_ino)!=(int(rd),int(ri),int(d),int(i)): raise ValueError("Probe identity changed")\nos.rmdir(p)',
        [root, image, ...identity.map(String)],
      );
      if (cleanup.exitCode !== 0 || cleanup.signal !== null) leftovers.push(image);
    } catch {
      leftovers.push(image);
      cleanupReason = 'Image cleanup outcome is unknown';
    }
  }
  let auditUnknown = false;
  try {
    const scan = await run(
      'import json, os, sys\nr,n,dev,ino=sys.argv[1:]\ns=os.stat(r)\nif (s.st_dev,s.st_ino)!=(int(dev),int(ino)): raise ValueError("Probe root identity changed")\nprint(json.dumps([os.path.join(r, x) for x in os.listdir(r) if x == n or x.startswith(".container-pods-" + n + ".")]))',
      [root, name, ...(identity?.slice(0, 2).map(String) ?? ['-1', '-1'])],
    );
    if (scan.exitCode === 0 && scan.signal === null) {
      const paths: unknown = JSON.parse(scan.stdout);
      if (Array.isArray(paths) && paths.every((path: unknown) => typeof path === 'string')) {
        for (const path of paths) if (!leftovers.includes(path)) leftovers.push(path);
      } else auditUnknown = true;
    } else auditUnknown = true;
  } catch {
    auditUnknown = true;
  }
  if (auditUnknown) cleanupReason = 'Probe namespace could not be verified';
  const error =
    failure instanceof Error
      ? {
          name: failure.name,
          message: failure.message,
          podName: name,
          ...(failure instanceof BareLockError || failure instanceof BareJournalError
            ? { path: failure.path }
            : {}),
        }
      : { name: 'Error', message: String(failure), podName: name };
  return {
    ...observed,
    rename:
      failure === undefined
        ? { status: 'ok', value: true }
        : { status: 'unsupported', value: error },
    cleanup: leftovers.length
      ? {
          status: 'unsupported',
          value: leftovers,
          ...(cleanupReason
            ? { reason: cleanupReason }
            : !imageCreated
              ? { reason: 'Temporary image location could not be verified' }
              : {}),
        }
      : auditUnknown
        ? { status: 'unknown', value: [], reason: 'Probe namespace could not be verified' }
        : !imageCreated
          ? {
              status: 'unknown',
              value: [],
              reason: 'Temporary image location could not be verified',
            }
          : { status: 'ok', value: [] },
  };
}

/** Facts are limited to the selected operands and observations made on the node. */
interface BareFacts {
  python: string;
  root: string;
  os: string;
  version: string;
  supported: boolean;
  exists: boolean | null;
  absolute: boolean;
  directory: boolean | null;
  ownerUid: number | null;
  effectiveUid: number;
  device: number | null;
  inode: number | null;
}

/** Validate the small observation receipt without duplicating the interpreter gate. */
function isFacts(value: unknown): value is BareFacts {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  const bool = (x: unknown) => x === null || typeof x === 'boolean';
  const number = (x: unknown) =>
    x === null || (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0);
  return (
    typeof v.python === 'string' &&
    typeof v.root === 'string' &&
    typeof v.os === 'string' &&
    typeof v.version === 'string' &&
    /^\d+\.\d+\.\d+$/.test(v.version) &&
    typeof v.supported === 'boolean' &&
    bool(v.exists) &&
    typeof v.absolute === 'boolean' &&
    bool(v.directory) &&
    number(v.ownerUid) &&
    typeof v.effectiveUid === 'number' &&
    number(v.effectiveUid) &&
    number(v.device) &&
    number(v.inode) &&
    (v.exists === true
      ? v.ownerUid !== null &&
        v.device !== null &&
        v.inode !== null &&
        typeof v.directory === 'boolean'
      : v.ownerUid === null &&
        v.device === null &&
        v.inode === null &&
        (v.exists === false ? v.directory === false : v.directory === null))
  );
}
