/** Observe bare host prerequisites and exercise its public lifecycle. */
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { createBareLinuxDriver, createBareMacosDriver } from '../bare-driver.js';
import { invokeExec, type Exec, type ExecResult } from '../exec.js';
import { bareEnvironment, barePythonSupported } from './command.js';
import { BareExecError } from './filesystem.js';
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

/** A completed command's own diagnostic, including silent exits and signals. */
function termination(result: ExecResult): string {
  return (
    result.stderr ||
    (result.signal
      ? `terminated by signal ${result.signal}`
      : `exited with code ${String(result.exitCode)}`)
  );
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
    const uname = await invokeExec(exec, {
      command: '/usr/bin/uname',
      args: ['-s'],
      env: bareEnvironment,
    });
    if (uname.exitCode === 0 && uname.signal === null) {
      system = uname.stdout.trim().toLowerCase();
      os = {
        status: system === 'darwin' || system === 'linux' ? 'ok' : 'unsupported',
        value: system,
      };
    } else
      os = {
        status: 'unsupported',
        value: null,
        reason: termination(uname),
      };
    return {
      os,
      python: { status, value: { path: python, version: null }, reason },
      root: { status: safeRoot ? 'unknown' : 'unsupported', value: rootValue, reason },
      ready: unknownReady,
    };
  };
  if (!safePython) return unavailable('unsupported', 'Invalid interpreter path');
  // POSIX test, getconf and pathname resolution govern the absence checks:
  // https://pubs.opengroup.org/onlinepubs/9799919799/utilities/test.html
  // https://pubs.opengroup.org/onlinepubs/9799919799/utilities/getconf.html
  // https://pubs.opengroup.org/onlinepubs/9799919799/basedefs/V1_chap04.html#tag_04_16
  const result = await invokeExec(exec, {
    command: '/bin/sh',
    args: [
      '-c',
      `dir=\${0%/*}; [ -n "$dir" ] || dir=/
base=\${0##*/}
if [ ! -d "$dir" ] || [ ! -x "$dir" ]; then printf 'interpreter parent is not searchable\n' >&2; exit 1; fi
namemax=$(getconf NAME_MAX "$dir" 2>/dev/null) || { printf 'NAME_MAX unavailable\n' >&2; exit 1; }
pathmax=$(getconf PATH_MAX "$dir" 2>/dev/null) || { printf 'PATH_MAX unavailable\n' >&2; exit 1; }
case "$namemax:$pathmax" in *[!0-9:]*|:*|*:) printf 'path limits unavailable\n' >&2; exit 1;; esac
if [ "\${#base}" -gt "$namemax" ]; then printf 'interpreter basename exceeds NAME_MAX\n' >&2; exit 1; fi
if [ "\${#0}" -ge "$pathmax" ]; then printf 'interpreter path exceeds PATH_MAX\n' >&2; exit 1; fi
if [ ! -e "$0" ] && [ ! -L "$0" ]; then exit 127; fi
"$0" -I -S -B -c "$1" "$2"
s=$?
if [ "$s" -ne 0 ]; then printf '\ninterpreter exited with status %s\n' "$s" >&2; exit 1; fi`,
      safePython,
      facts,
      safeRoot ?? '',
    ],
    env: bareEnvironment,
  });
  if (result.exitCode !== 0 || result.signal !== null)
    return unavailable(
      result.exitCode === 127 && result.signal === null ? 'missing' : 'unsupported',
      termination(result),
    );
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
    invokeExec(exec, {
      command: safePython,
      args: ['-I', '-S', '-B', '-c', source, image],
      env: bareEnvironment,
    });
  let failure: unknown;
  let failed = false;
  let executorFailure: BareExecError | undefined;
  const setup = await run('import os, sys; os.mkdir(sys.argv[1], 0o700)');
  const made = setup.exitCode === 0 && setup.signal === null;
  if (!made) {
    failed = true;
    failure = new Error(termination(setup));
  } else {
    try {
      await driver.create(image, name);
      await driver.remove(name);
    } catch (error) {
      if (error instanceof BareExecError) executorFailure = error;
      else {
        failed = true;
        failure = error;
      }
    }
  }
  if (made) {
    const cleanup = await run('import os, sys; os.rmdir(sys.argv[1])').catch((error: unknown) => {
      if (executorFailure) throw executorFailure.rejection;
      throw error;
    });
    if (cleanup.exitCode !== 0 || cleanup.signal !== null) {
      if (!failed) failure = new Error(termination(cleanup));
      failed = true;
    }
  }
  if (executorFailure) throw executorFailure.rejection;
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
