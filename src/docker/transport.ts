/** Byte-preserving, single-attempt dispatch to the isolated node interpreter. */
import { recordEngineMessage } from './mutation.js';
import { buildSource } from './build-source.js';
import { admissionSource } from './admission-source.js';
import { sampleSource } from './sample-source.js';
import { memorySource } from './memory-source.js';
import { lifecycleSource } from './lifecycle-source.js';
import { scopeSource } from './scope-source.js';
import { inspectSource } from './inspect-source.js';
/** Maximum control frame size, matching the node helper's Engine response cap. @internal */
export const dockerFrameLimit = 4 * 1024 * 1024;
import { inspect, types } from 'node:util';

import type { Exec, ExecResult } from '../exec.js';
import { dispatchMutation, mutationInProgress, observeExecutor } from '../invocation-boundary.js';

/** Trusted node dependencies shared by Docker operations. @internal */
export interface DockerConnection {
  /** The sole execution boundary, including cancellation and byte capture. */
  readonly exec: Exec;
  /** Absolute path to the node's isolated Python interpreter. */
  readonly python: string;
  /** Explicit Engine Unix socket on that same node. */
  readonly socket: string;
  /** Total management deadline, including interpreter startup. */
  readonly timeoutMs: number;
}

/** The executor did not supply an attributable, complete control receipt. @beta */
export class DockerTransportError extends Error {
  /** Report an unavailable or invalid helper receipt without exposing its contents. */
  constructor() {
    super('Docker node transport failed or returned an invalid receipt');
    this.name = 'DockerTransportError';
  }
}

/** Read only an ordinary own data property, before yielding to the executor. @internal */
export function option(input: unknown, key: string): unknown {
  if (typeof input !== 'object' || input === null || types.isProxy(input)) {
    throw new TypeError('Invalid Docker options');
  }
  const descriptor = Object.getOwnPropertyDescriptor(input, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
    throw new TypeError('Missing Docker option or unexpected accessor');
  }
  return descriptor.value;
}

/** Preserve exact POSIX path spelling across the UTF-8 protocol, never resolve locally. @internal */
export function nodePath(input: object, key: string): string {
  const value = option(input, key);
  if (
    typeof value !== 'string' ||
    !value.startsWith('/') ||
    /[\p{Cc}\p{Cs}]/u.test(value) ||
    value
      .slice(1)
      .split('/')
      .some((part) => !part || part === '.' || part === '..')
  ) {
    throw new TypeError('Invalid absolute node path');
  }
  return value;
}

/** Length counts UTF-8 bytes. The protocol version is independent of the Engine API. */
function frame(body: object): Buffer {
  const payload = Buffer.from(JSON.stringify(body));
  if (payload.length > dockerFrameLimit)
    throw new RangeError('Docker request exceeds the control frame limit');
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(payload.length);
  return Buffer.concat([prefix, payload]);
}

/** Reject wrapper output, partial delivery and lossy text-only execution. */
function receipt({ exitCode, signal, stdoutBytes }: ExecResult): unknown {
  if (
    exitCode !== 0 ||
    signal !== null ||
    !stdoutBytes ||
    stdoutBytes.length < 4 ||
    stdoutBytes.length > dockerFrameLimit + 4
  ) {
    throw new DockerTransportError();
  }
  const data = Buffer.from(stdoutBytes);
  if (data.readUInt32BE() !== data.length - 4) {
    throw new DockerTransportError();
  }
  const payload = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    data.subarray(4),
  );
  const body: unknown = JSON.parse(payload, (_key, value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      Object.setPrototypeOf(value, null);
    }
    return value;
  });
  // Only fixed field names, strings, booleans, nulls and small integers are
  // projected. A repeated field cannot survive this exact compact round trip.
  if (JSON.stringify(body) !== payload || option(body, 'protocol') !== 1) {
    throw new DockerTransportError();
  }
  if (typeof body === 'object' && body !== null && Object.hasOwn(body, 'providerDiagnostic')) {
    const diagnostic = option(body, 'providerDiagnostic');
    if (typeof diagnostic !== 'string') throw new DockerTransportError();
    recordEngineMessage(diagnostic);
  }
  return option(body, 'result');
}

/**
 * Run library-owned constant source. Only validated protocol data reaches stdin.
 * A transport failure can follow completion, so never replay or include raw diagnostics.
 * @internal
 */
export async function dispatch(
  input: DockerConnection,
  request: {
    readonly action?: string;
    readonly discardPendingExecs?: boolean;
    readonly verb?: string;
    readonly expected?: string | undefined;
    readonly cgroupParent?: string;
    readonly memory?: number;
    readonly memorySwap?: number | string;
    readonly build?: object;
    readonly template?: object;
    readonly bindGrants?: readonly object[];
    readonly image?: string;
    readonly signal?: string;
    readonly argv?: string[] | 'image';
    readonly initPid?: number;
    readonly startedAt?: string;
    readonly tty?: boolean;
    readonly env?: string[];
    readonly input?: string | undefined;
    readonly user?: string;
    readonly cwd?: string;
    readonly timeout?: number;
    readonly namespace?: string;
    readonly daemonId?: string;
    readonly dockerd?: string | undefined;
    readonly name?: string | undefined;
    readonly entries?: string[][] | undefined;
    readonly operation: 'inspect' | 'scope';
    readonly stateDirectory: string;
  },
): Promise<unknown> {
  const python = nodePath(input, 'python');
  const socket = nodePath(input, 'socket');
  const timeoutMs = option(input, 'timeoutMs');
  const exec = option(input, 'exec');
  // Node shortens out-of-range timers to one millisecond.
  if (
    typeof timeoutMs !== 'number' ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2147483647 ||
    typeof exec !== 'function'
  ) {
    throw new TypeError('Invalid Docker deadline or executor');
  }
  const stdin = frame({
    protocol: 1,
    socket,
    timeoutMs,
    operation: request.operation,
    action: request.action,
    verb: request.verb,
    discardPendingExecs: request.discardPendingExecs,
    expected: request.expected,
    cgroupParent: request.cgroupParent,
    memory: request.memory,
    memorySwap: request.memorySwap,
    image: request.image,
    build: request.build,
    template: request.template,
    bindGrants: request.bindGrants,
    signal: request.signal,
    argv: request.argv,
    initPid: request.initPid,
    startedAt: request.startedAt,
    tty: request.tty,
    env: request.env,
    input: request.input,
    user: request.user,
    cwd: request.cwd,
    timeout: request.timeout,
    namespace: request.namespace,
    daemonId: request.daemonId,
    dockerd: request.dockerd,
    name: request.name,
    entries: request.entries,
    stateDirectory: nodePath(request, 'stateDirectory'),
  });
  const deadline = performance.now() + timeoutMs;
  const controller = new AbortController();
  const { signal } = controller;
  const executorRejections: unknown[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new DockerTransportError());
      controller.abort();
    }, timeoutMs);
  });
  try {
    const execute = () =>
      observeExecutor(() =>
        (exec as Exec)({
          command: python,
          args: [
            '-I',
            '-S',
            '-B',
            '-c',
            request.operation === 'inspect'
              ? inspectSource
              : request.action === 'build' || request.action === 'build-preview'
                ? buildSource
                : request.action === 'admission' || request.action === 'run'
                  ? admissionSource
                  : request.action === 'samples'
                    ? sampleSource
                    : request.action === 'memory'
                      ? memorySource
                      : request.action === 'lifecycle' || request.action === 'image-budget'
                        ? lifecycleSource
                        : scopeSource,
            String(timeoutMs),
          ],
          cwd: '/',
          env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
          stdin,
          captureOutputBytes: true,
          signal,
          killSignal: 'SIGKILL',
          killProcessGroup: true,
        }),
      ).catch((error: unknown) => {
        executorRejections.push(error);
        throw error;
      });
    const result = await Promise.race([
      expired,
      request.action === 'build' ||
      request.action === 'lifecycle' ||
      request.action === 'memory' ||
      request.action === 'metadata' ||
      request.action === 'admission'
        ? dispatchMutation(execute)
        : execute(),
    ]);
    signal.throwIfAborted();
    const value = receipt(result);
    // A synchronous executor can prevent timer delivery until after resolution.
    if (performance.now() >= deadline) throw new DockerTransportError();
    return value;
  } catch (cause) {
    const rejected = executorRejections.some((error) => Object.is(cause, error));
    if (rejected && request.operation === 'inspect') {
      // Retain caller evidence without including it in default inspection.
      const error = new DockerTransportError();
      Object.defineProperty(error, 'cause', { value: cause });
      Object.defineProperty(error, inspect.custom, { value: () => error.stack ?? error.message });
      throw error;
    }
    if (
      rejected &&
      (((request.action === 'build-preview' ||
        request.action === 'run' ||
        request.action === 'identity' ||
        request.action === 'image-budget' ||
        request.action === 'creation') &&
        mutationInProgress()) ||
        request.action === 'lifecycle' ||
        request.action === 'memory' ||
        request.action === 'build' ||
        request.action === 'metadata' ||
        request.action === 'admission')
    )
      throw cause;
    // Parser exceptions may quote malformed control frames.
    throw new DockerTransportError();
  } finally {
    clearTimeout(timer);
  }
}
