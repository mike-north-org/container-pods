/** Observe bare host prerequisites and exercise its public lifecycle. */
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { createBareLinuxDriver, createBareMacosDriver } from '../bare-driver.js';
import type { Exec } from '../exec.js';
import { bareEnvironment, barePythonSupported } from './command.js';
import { normalizeBarePath } from './path.js';

/** One observed requirement; unknown means it could not be checked. */
export interface BareObservation<T> {
  /** Relationship of the observation to the requirement. */
  readonly status: 'ok' | 'missing' | 'unsupported' | 'unknown';
  /** Observed value, or null where unavailable. */
  readonly value: T;
  /** Explanation when the observation cannot be made. */
  readonly reason?: string;
}

/** Read-only facts and the outcome of a throwaway lifecycle. */
export interface BareInspection {
  /** Operating system reported by the node. */
  readonly os: BareObservation<string | null>;
  /** The supplied interpreter and its observed version. */
  readonly python: BareObservation<{ path: string; version: string | null }>;
  /** Root properties; owner and uid are observations, not prerequisites. */
  readonly root: BareObservation<{
    path: string;
    absolute: boolean;
    exists: boolean | null;
    directory: boolean | null;
    owner: number | null;
    uid: number | null;
  }>;
  /** Whether create, remove, and image cleanup succeeded. */
  readonly ready: BareObservation<{ name: string; error?: string; message?: string } | null>;
}

/** Caller-selected node and paths. */
export interface BareInspectOptions {
  /** Executes commands on the node. */
  readonly exec: Exec;
  /** Absolute interpreter path. */
  readonly python: string;
  /** Absolute management root; the caller has exclusive use during inspection. */
  readonly root: string;
}

/** Read facts even with an interpreter older than the lifecycle gate. */
const facts = String.raw`
import json, os, stat, sys
try:
    info = os.stat(sys.argv[1])
    exists, directory, owner = True, stat.S_ISDIR(info.st_mode), info.st_uid
except (FileNotFoundError, NotADirectoryError):
    exists, directory, owner = False, False, None
except OSError:
    exists, directory, owner = None, None, None
print(json.dumps({'version': '.'.join(map(str, sys.version_info[:3])), 'supported': ${barePythonSupported}, 'platform': sys.platform, 'exists': exists, 'directory': directory, 'owner': owner, 'uid': os.geteuid()}))
`;

/** Distinguish an executor's command-start failure from a transport failure. */
function isLaunchFailure(error: unknown): error is Error & { code: string } {
  if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string')
    return false;
  if ('syscall' in error)
    return typeof error.syscall === 'string' && error.syscall.startsWith('spawn');
  return [
    'ENOENT',
    'ENOTDIR',
    'EACCES',
    'ENAMETOOLONG',
    'ELOOP',
    'E2BIG',
    'ENOEXEC',
    'EISDIR',
    'EPERM',
    'ETXTBSY',
  ].includes(error.code);
}

/**
 * Check a bare host by creating and removing an `inspect-` pod and an empty
 * image under root. The caller must have exclusive use of root throughout.
 * A failed operation may leave those entries behind; an uncertain remove is
 * not retried because its node-side lock may still be held.
 */
export async function inspectBareNode({
  exec,
  python,
  root,
}: BareInspectOptions): Promise<BareInspection> {
  let system: string | null = null;
  let os: BareInspection['os'] = {
    status: 'unknown',
    value: system,
  };
  let safeRoot: string | undefined;
  let safePython: string | undefined;
  try {
    safeRoot = normalizeBarePath(root);
  } catch {
    /* Invalid paths are observations. */
  }
  try {
    safePython = normalizeBarePath(python);
  } catch {
    /* Invalid paths are observations. */
  }
  const rootValue: BareInspection['root']['value'] = {
    path: root,
    absolute: posix.isAbsolute(root),
    exists: null,
    directory: null,
    owner: null,
    uid: null,
  };
  const unknownReady: BareInspection['ready'] = {
    status: 'unknown',
    value: null,
    reason: 'Prerequisites not established',
  };
  /** Keep independently observed OS when the interpreter cannot report facts. */
  const unavailable = async (
    status: 'missing' | 'unsupported',
    reason: string,
  ): Promise<BareInspection> => {
    try {
      const uname = await exec({ command: '/usr/bin/uname', args: ['-s'], env: bareEnvironment });
      if (uname.exitCode === 0 && uname.signal === null) {
        system = uname.stdout.trim().toLowerCase();
        os = {
          status: system === 'darwin' || system === 'linux' ? 'ok' : 'unsupported',
          value: system,
        };
      } else
        os = {
          status: 'unknown',
          value: null,
          reason: uname.stderr || 'OS command did not complete successfully',
        };
    } catch (error) {
      if (!isLaunchFailure(error)) throw error;
      os = { status: 'unknown', value: null, reason: error.message };
    }
    return {
      os,
      python: { status, value: { path: python, version: null }, reason },
      root: { status: safeRoot ? 'unknown' : 'unsupported', value: rootValue, reason },
      ready: unknownReady,
    };
  };
  if (!safePython) return unavailable('unsupported', 'Invalid interpreter path');
  let result;
  for (;;) {
    try {
      result = await exec({
        command: safePython,
        args: ['-I', '-S', '-B', '-c', facts, safeRoot ?? ''],
        env: bareEnvironment,
      });
      break;
    } catch (error) {
      if (!isLaunchFailure(error)) throw error;
      if (error.code === 'E2BIG' && safeRoot) {
        safeRoot = undefined;
        continue;
      }
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR' && error.code !== 'EACCES')
        return unavailable('unsupported', error.message);
      let missing = false;
      try {
        const stat = await exec({
          command: '/usr/bin/stat',
          args: ['-L', safePython],
          env: bareEnvironment,
        });
        missing =
          stat.signal === null &&
          stat.exitCode !== 0 &&
          /(?:No such file or directory|Not a directory)\s*$/.test(stat.stderr);
      } catch (cause) {
        if (!isLaunchFailure(cause)) throw cause;
      }
      return unavailable(missing ? 'missing' : 'unsupported', error.message);
    }
  }
  if (result.exitCode !== 0 || result.signal !== null)
    return unavailable('unsupported', result.stderr || 'Interpreter did not run');
  let observed: {
    version: string;
    supported: boolean;
    platform: string;
    exists: boolean | null;
    directory: boolean | null;
    owner: number | null;
    uid: number;
  };
  try {
    const value: unknown = JSON.parse(result.stdout);
    if (!value || typeof value !== 'object') throw new Error('Invalid facts');
    const data = value as Record<string, unknown>;
    if (
      typeof data.version !== 'string' ||
      !/^\d+\.\d+\.\d+$/.test(data.version) ||
      typeof data.supported !== 'boolean' ||
      typeof data.platform !== 'string' ||
      ![true, false, null].includes(data.exists as boolean | null) ||
      ![true, false, null].includes(data.directory as boolean | null) ||
      (data.owner !== null && typeof data.owner !== 'number') ||
      typeof data.uid !== 'number'
    )
      throw new Error('Invalid facts');
    observed = data as unknown as typeof observed;
  } catch {
    return unavailable('unsupported', 'Invalid interpreter observations');
  }
  system = observed.platform;
  os = { status: system === 'darwin' || system === 'linux' ? 'ok' : 'unsupported', value: system };
  const rootStatus = !safeRoot
    ? 'unsupported'
    : observed.exists === false
      ? 'missing'
      : observed.exists && observed.directory
        ? 'ok'
        : 'unsupported';
  const current: BareInspection = {
    os,
    python: {
      status: observed.supported ? 'ok' : 'unsupported',
      value: { path: python, version: observed.version },
    },
    root: {
      status: rootStatus,
      value: {
        ...rootValue,
        exists: safeRoot ? observed.exists : null,
        directory: safeRoot ? observed.directory : null,
        owner: safeRoot ? observed.owner : null,
        uid: observed.uid,
      },
    },
    ready: unknownReady,
  };
  if (!safeRoot || os.status !== 'ok' || current.python.status !== 'ok' || rootStatus !== 'ok')
    return current;
  const name = `inspect-${randomUUID()}`;
  const image = posix.join(safeRoot, `.container-pods-${name}.image`);
  const driver = (system === 'darwin' ? createBareMacosDriver : createBareLinuxDriver)({
    exec,
    python: safePython,
    root: safeRoot,
    startFence: () => true,
  });
  const run = (source: string) =>
    exec({
      command: safePython,
      args: ['-I', '-S', '-B', '-c', source, image],
      env: bareEnvironment,
    });
  let failure: unknown;
  let failed = false;
  let made = false;
  try {
    const setup = await run('import os, sys; os.mkdir(sys.argv[1], 0o700)');
    if (setup.exitCode !== 0 || setup.signal !== null)
      throw new Error(setup.stderr || 'Image creation failed');
    made = true;
    await driver.create(image, name);
    await driver.remove(name);
  } catch (error) {
    failed = true;
    failure = error;
  }
  if (made) {
    try {
      const cleanup = await run('import os, sys; os.rmdir(sys.argv[1])');
      if (cleanup.exitCode !== 0 || cleanup.signal !== null)
        throw new Error(cleanup.stderr || 'Image cleanup failed');
    } catch (error) {
      if (!failed) failure = error;
      failed = true;
    }
  }
  return {
    ...current,
    ready: !failed
      ? { status: 'ok', value: { name } }
      : {
          status: 'unsupported',
          value: {
            name,
            error: failure instanceof Error ? failure.name : 'Error',
            message: `${name}: ${failure instanceof Error ? failure.message : 'Unknown failure'}`,
          },
        },
  };
}
