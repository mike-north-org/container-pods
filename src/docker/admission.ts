/** Buffered guest commands tied to a specific run of a managed container. */
import type { GuestExecOptions, PodIdentityOptions } from '../pod-driver.js';
import { types } from 'node:util';
import { isPodName } from '../pod-name.js';
import { PodReplacedError } from '../pod-driver.js';
import {
  mutationCheckpoint,
  structuredRefusal,
  isExecutorRejection,
} from '../invocation-boundary.js';
import { dockerMutation } from './mutation.js';
import { markLibraryError } from '../error-ownership.js';
import {
  expected as expectedId,
  checkSelection,
  bindScope,
  DockerUnsupportedError,
  requireAuthority,
  type Scope,
} from './scope.js';
import { dispatch, DockerTransportError, option } from './transport.js';

function fullId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}
function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
/** Copy only literal own arguments before calling the authority callback. */
function snapshot(argv: readonly string[]) {
  if (!Array.isArray(argv) || types.isProxy(argv) || !argv.length || argv.length > 4194304)
    throw TypeError('Invalid Docker exec command');
  return Array.from({ length: argv.length }, (_, i) => {
    const arg = option(argv, String(i));
    if (typeof arg !== 'string' || (!i && !arg) || arg.includes('\0') || /\p{Cs}/u.test(arg))
      throw TypeError('Invalid Docker exec argument');
    return arg;
  });
}
/** A publication can restart without changing its immutable ID. */
interface Run {
  instanceId: string;
  initPid: number;
  startedAt: string;
}
/** Docker guest options, including an optional publication fence. @beta */
export interface DockerExecOptions extends GuestExecOptions, PodIdentityOptions {
  /** Raw merged terminal output for hooks without piped input. */
  tty?: boolean;
  /** Linux user or UID with optional group or GID. */
  user?: string;
  /** Absolute guest path, resolved only by the Engine. */
  cwd?: string;
}

function selection(value: unknown, expected?: string): Run {
  const instanceId = option(value, 'instanceId'),
    initPid = option(value, 'initPid'),
    startedAt = option(value, 'startedAt');
  if (
    !fullId(instanceId) ||
    !positive(initPid) ||
    typeof startedAt !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(startedAt) ||
    !Number.isFinite(Date.parse(startedAt))
  )
    throw TypeError('Invalid Docker run');
  // A successful receipt must respect the same fence as a replacement receipt.
  if (expected !== undefined && instanceId !== expected)
    throw markLibraryError(new PodReplacedError(expected, instanceId));
  return { instanceId, initPid, startedAt };
}
/** Observe the run under the name lock, rejecting a missing or replaced expected publication. @internal */
export async function dockerRun(input: Scope, name: string, o?: PodIdentityOptions) {
  if (!isPodName(name)) throw TypeError('Invalid Docker name');
  const { base, connection } = bindScope(input);
  const id = expectedId(o);
  const result = await dispatch(connection, { ...base, name, action: 'run', expected: id });
  checkSelection(result, id);
  return selection(result, id);
}

/** Snapshot the Engine defaults together with the run fence used by every hook. @internal */
export async function hookRun(input: Scope, name: string, instanceId: string) {
  if (!isPodName(name) || !fullId(instanceId)) throw TypeError('Invalid Docker hook target');
  const { base, connection } = bindScope(input);
  const raw = await dispatch(connection, {
    ...base,
    name,
    action: 'run',
    verb: 'hooks',
    expected: instanceId,
  });
  checkSelection(raw, instanceId);
  const run = selection(raw, instanceId);
  const user = option(raw, 'user'),
    entries = option(raw, 'env');
  if (typeof user !== 'string' || !Array.isArray(entries))
    throw Error('Invalid Docker hook context');
  const env = Object.create(null) as Record<string, string>;
  for (const entry of entries) {
    if (typeof entry !== 'string' || entry.indexOf('=') < 1)
      throw Error('Invalid Docker hook environment');
    const i = entry.indexOf('=');
    env[entry.slice(0, i)] = entry.slice(i + 1);
  }
  return { run, user: user || 'root', env };
}

/** Terminal EOF closes Moby's output pipes, so piped input requires multiplexing. */
function options(value: DockerExecOptions, hook: boolean) {
  const get = (key: string) => (Object.hasOwn(value, key) ? option(value, key) : undefined);
  const stdin = get('stdin'),
    raw = get('env'),
    tty = get('tty') ?? false,
    user = get('user') ?? '',
    cwd = get('cwd') ?? '';
  const account = /^(?:[a-z_][a-z0-9_-]*|[0-9]+)$/;
  if (
    typeof tty !== 'boolean' ||
    typeof user !== 'string' ||
    typeof cwd !== 'string' ||
    (cwd && (!cwd.startsWith('/') || /[\p{Cc}\p{Cs}]/u.test(cwd))) ||
    (user &&
      (user.split(':').length > 2 ||
        user
          .split(':')
          .some(
            (part) => !account.test(part) || (/^\d/.test(part) && Number(part) > 2147483647),
          ))) ||
    (stdin !== undefined && (tty || !(typeof stdin === 'string' || types.isUint8Array(stdin))))
  )
    throw TypeError('Invalid Docker guest options');
  const env: string[] = [];
  if (raw !== undefined) {
    if (
      !raw ||
      typeof raw !== 'object' ||
      types.isProxy(raw) ||
      Array.isArray(raw) ||
      (Object.getPrototypeOf(raw) !== null && Object.getPrototypeOf(raw) !== Object.prototype)
    )
      throw TypeError('Invalid Docker environment');
    for (const key of Reflect.ownKeys(raw)) {
      if (
        typeof key !== 'string' ||
        (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(key) && !(hook && /^BASH_FUNC_[^\0=]+%%$/.test(key)))
      )
        throw TypeError('Invalid Docker variable');
      const v = option(raw, key);
      if (typeof v !== 'string' || /[\0\p{Cs}]/u.test(v)) throw TypeError('Invalid Docker value');
      env.push(key + '=' + v);
    }
  }
  return {
    tty,
    user,
    cwd,
    env,
    input: stdin === undefined ? undefined : Buffer.from(stdin).toString('base64'),
  };
}

/** Only canonical base64 can carry guest bytes through a compact JSON receipt. */
function bytes(value: unknown) {
  if (typeof value !== 'string') return;
  const data = Buffer.from(value, 'base64');
  return data.toString('base64') === value ? data : undefined;
}

/** Partial output can include daemon diagnostics and is never a guest result. @beta */
export class DockerUncertainExecError extends Error {
  // Private storage keeps captured bytes out of default inspection and serialization.
  readonly #output: { stdout: Buffer; stderr: Buffer } | undefined;
  /** This publication requires reconciliation before any new run grant. */
  readonly quiescent = false;
  /** Full publication ID requiring reconciliation. */
  readonly instanceId: string;
  /** Record uncertain admission and retain optional evidence privately. */
  constructor(
    instanceId: string,
    output?: {
      /** Unverified standard output, potentially including daemon text. */
      stdout: Buffer;
      /** Unverified standard error, potentially including secrets. */
      stderr: Buffer;
    },
    rejection?: {
      /** Original executor rejection. */
      cause: unknown;
    },
  ) {
    super('Docker exec outcome is uncertain', {
      cause: rejection ? rejection.cause : new DockerTransportError(),
    });
    this.instanceId = instanceId;
    this.#output = output;
  }
  /**
   * Return independent copies of unverified partial streams, or undefined
   * when no bytes were reported. They may contain daemon text and anything
   * the guest printed, including secrets. Do not log or persist them whole.
   */
  untrustedOutput():
    | {
        /** Unverified standard output, potentially including daemon text. */
        stdout: Buffer;
        /** Unverified standard error, potentially including secrets. */
        stderr: Buffer;
      }
    | undefined {
    if (!this.#output) return undefined;
    // Pooled copies can expose other streams through the backing ArrayBuffer.
    const { stdout, stderr } = this.#output;
    const out = Buffer.alloc(stdout.length),
      err = Buffer.alloc(stderr.length);
    stdout.copy(out);
    stderr.copy(err);
    return { stdout: out, stderr: err };
  }
}

/**
 * Return the exit status and the bytes delivered by the Engine. After
 * upgrade the router can append an attach diagnostic to ordinary output
 * even after a verified process exit. No payload text proves failure. If a
 * background process keeps output open for more than two seconds after the
 * command exits, the Engine can cut the stream. Bytes can be lost even when
 * the exit status is normal. The Engine emits exec_die after its stream wait,
 * so the interval between that event and EOF cannot identify a cutoff.
 *
 * Classified errors preserve callback failures as causes. Default inspection
 * omits causes and providerDiagnostic, which can contain untrusted text.
 * Read untrustedOutput() explicitly for partial attachment bytes.
 *
 * Trust the direct Engine to return this registration. Inspect cannot
 * distinguish substitutions with identical visible fields but different
 * environment, working directory or inherited user.
 * Execute once in the selected run. The caller maintains stable socket, root
 * and daemon ownership and reconciles uncertainty before granting further writes.
 * An indeterminate exec marks the publication non-quiescent (quiescent=false).
 * Serialize grants with exec results. A prior grant cannot cover this result.
 * Do not grant start, restart or resume until reconciled, even if PID 1 exited
 * and the Engine cleared ExecIDs. A delayed ExecStart can still select a task.
 * The caller timer covers dispatch. The executor must honor cancellation before
 * a queued launch. The helper watchdog starts inside Python and its termination
 * leaves the guest outcome indeterminate, proving neither signal nor cancellation.
 * Input and combined output each share a 4 MiB control frame with base64 overhead.
 * @see https://github.com/moby/moby/blob/docker-v29.10.1/daemon/monitor.go
 * @internal
 */
export function dockerAdmission(
  input: Scope,
  operation: 'admission' | 'exec' | 'hook' = 'admission',
) {
  const { base, connection, authorize } = bindScope(input);
  return dockerMutation(
    `docker.${operation}`,
    async (
      _boundary,
      name: string,
      selected: Run | undefined,
      command: readonly string[],
      settings: DockerExecOptions = {},
    ) => {
      let result: unknown, run: Run, tty: boolean;
      const checkpoint = mutationCheckpoint();
      let publication: string | undefined;
      try {
        if (!isPodName(name)) throw TypeError('Invalid Docker exec identity');
        const argv = snapshot(command);
        const io = options(settings, operation === 'hook');
        // Snapshot guest input before the first await. Both calls use the
        // same bound endpoint and the helper rechecks the run under lock.
        if (operation === 'exec') {
          const id = expectedId(settings);
          const observed = await dispatch(connection, {
            ...base,
            name,
            action: 'run',
            expected: id,
          });
          checkSelection(observed, id);
          run = selection(observed, id);
        } else {
          if (!selected) throw TypeError('Missing Docker run');
          run = selection(selected);
        }
        publication = run.instanceId;
        tty = io.tty;
        requireAuthority(authorize, name, base.dockerd);
        result = await dispatch(connection, {
          ...base,
          name,
          expected: run.instanceId,
          initPid: run.initPid,
          startedAt: run.startedAt,
          ...io,
          argv,
          action: 'admission',
          ...(operation === 'hook' ? { verb: 'hook' } : {}),
        });
      } catch (error) {
        if (publication && mutationCheckpoint() !== checkpoint)
          throw markLibraryError(
            new DockerUncertainExecError(
              publication,
              undefined,
              isExecutorRejection(error) ? { cause: error } : undefined,
            ),
          );
        throw error;
      }
      if (result && typeof result === 'object') {
        const r = result as Record<string, unknown>;
        const expected = run.instanceId;
        const stdoutBytes = bytes(r.stdout),
          stderrBytes = bytes(r.stderr);
        if (stdoutBytes && stderrBytes) {
          if (
            Object.keys(r).length === 9 &&
            r.phase === 'exited' &&
            r.instanceId === expected &&
            fullId(r.execId) &&
            positive(r.pid) &&
            r.initPid === run.initPid &&
            r.startedAt === run.startedAt &&
            typeof r.exitCode === 'number' &&
            Number.isInteger(r.exitCode) &&
            r.exitCode >= 0 &&
            r.exitCode <= 255 &&
            (!tty || !stderrBytes.length)
          ) {
            return {
              ...run,
              execId: r.execId,
              pid: r.pid,
              stdoutBytes,
              stderrBytes,
              stdout: stdoutBytes.toString(),
              stderr: stderrBytes.toString(),
              signal: null,
              exitCode: r.exitCode,
            };
          }
          throw markLibraryError(
            new DockerUncertainExecError(expected, {
              stdout: stdoutBytes,
              stderr: stderrBytes,
            }),
          );
        }
        if (Object.keys(r).length === 2) {
          if (r.phase === 'preflight') {
            if (r.reason === 'unsupported') throw markLibraryError(new DockerUnsupportedError());
            if (r.reason === 'unavailable') throw Error('Docker exec unavailable');
            if (r.replaced === null || (fullId(r.replaced) && r.replaced !== expected))
              throw markLibraryError(new PodReplacedError(expected, r.replaced ?? undefined));
          }
          if (r.phase === 'refused' && r.status === 409)
            throw structuredRefusal(Error('Engine refused exec registration'));
        }
      }
      throw markLibraryError(new DockerUncertainExecError(run.instanceId));
    },
    (error): error is Error =>
      error instanceof DockerUncertainExecError ||
      error instanceof DockerUnsupportedError ||
      error instanceof PodReplacedError,
  );
}
