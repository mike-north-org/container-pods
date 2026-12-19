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
    boolean | { name: string; message: string; path?: string } | null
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
 * Inspect the selected node by creating and removing a throwaway pod named
 * `inspect-` followed by a UUID, using a temporary empty image. Cleanup reports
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
  let observed: BareInspection;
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
        return unavailable('unsupported', 'Interpreter path could not be observed or executed');
      }
    }
    throw error;
  }
  try {
    if (result.exitCode !== 0 || result.signal !== null) throw new Error('Incomplete receipt');
    if (!result.stdout.startsWith('bare-inspect-v1:')) throw new Error('Unframed receipt');
    const receipt: unknown = JSON.parse(result.stdout.slice('bare-inspect-v1:'.length));
    if (
      !isBareInspection(receipt) ||
      receipt.python.value.path !== safePython ||
      receipt.root.value.path !== (safeRoot ?? '')
    )
      throw new Error('Invalid receipt');
    observed = {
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
  if (
    observed.os.status !== 'ok' ||
    observed.python.status !== 'ok' ||
    observed.root.status !== 'ok' ||
    safeRoot === null
  )
    return observed;
  return inspectLifecycle(exec, safePython, safeRoot, observed);
}

/** Exercise the same public lifecycle the caller will use, with an empty temporary image. */
async function inspectLifecycle(
  exec: Exec,
  python: string,
  root: string,
  observed: BareInspection,
): Promise<BareInspection> {
  const name = 'inspect-' + randomUUID();
  const imagePrefix = 'container-pods-' + name + '-';
  const driver = (observed.os.value === 'darwin' ? createBareMacosDriver : createBareLinuxDriver)({
    exec,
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
  let image: string | undefined;
  let failure: unknown;
  const made = await run('import sys, tempfile; print(tempfile.mkdtemp(prefix=sys.argv[1]))', [
    imagePrefix,
  ]);
  try {
    const candidate = made.stdout.trim();
    if (
      made.exitCode !== 0 ||
      made.signal !== null ||
      !posix.isAbsolute(candidate) ||
      posix.normalize(candidate) !== candidate ||
      !posix.basename(candidate).startsWith(imagePrefix)
    )
      throw new Error('Could not create inspection image');
    image = candidate;
    await driver.create(image, name);
    await driver.remove(name);
  } catch (error) {
    failure = error;
  }
  const leftovers: string[] = [];
  if (image !== undefined) {
    const cleanup = await run(
      'import os, sys\ntry: os.rmdir(sys.argv[1])\nexcept FileNotFoundError: pass',
      [image],
    );
    if (cleanup.exitCode !== 0 || cleanup.signal !== null) leftovers.push(image);
  }
  const scan = await run(
    'import json, os, sys\nr, n = sys.argv[1:]\nprint(json.dumps([os.path.join(r, x) for x in os.listdir(r) if x == n or x.startswith(".container-pods-" + n + ".")]))',
    [root, name],
  );
  if (scan.exitCode === 0 && scan.signal === null) {
    try {
      const paths: unknown = JSON.parse(scan.stdout);
      if (Array.isArray(paths) && paths.every((path: unknown) => typeof path === 'string'))
        leftovers.push(...paths);
      else leftovers.push(root);
    } catch {
      leftovers.push(root);
    }
  } else leftovers.push(root);
  const error =
    failure instanceof Error
      ? {
          name: failure.name,
          message: failure.message,
          ...(failure instanceof BareLockError || failure instanceof BareJournalError
            ? { path: failure.path }
            : {}),
        }
      : { name: 'Error', message: String(failure) };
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
          ...(image === undefined
            ? { reason: 'Temporary image location could not be verified' }
            : {}),
        }
      : image === undefined
        ? { status: 'unknown', value: [], reason: 'Temporary image location could not be verified' }
        : { status: 'ok', value: [] },
  };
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
      (!Object.hasOwn(item, 'reason') || typeof item.reason === 'string') &&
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
  if (
    record.rename.status === 'ok' &&
    (record.root.status !== 'ok' || record.python.status !== 'ok' || record.os.status !== 'ok')
  )
    return false;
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
