/** Send bounded LXD HTTP requests and observe daemon operations. */
import { setTimeout as delay } from 'node:timers/promises';
import type { Exec } from '../exec.js';
import { markLibraryError } from '../error-ownership.js';
import type { LxdRemote } from './remote.js';
import { providerError, withProviderDiagnostic } from '../mutation-error.js';
import { dispatchMutation, mutationInProgress, structuredRefusal } from '../invocation-boundary.js';

/** A single HTTP request exhausted its time budget. */
export class LxdRequestTimeoutError extends Error {
  constructor(cause?: unknown) {
    super('LXD operation timed out', cause === undefined ? undefined : { cause });
  }
}
/** Observation ended without determining whether the daemon operation completed. */
export class LxdOperationDeadlineError extends Error {
  constructor(operation = 'operation') {
    super(`LXD ${operation} observation timed out`);
  }
}
/** A completed asynchronous operation returned a failure from the daemon. */
export class LxdCompletedOperationError extends Error {
  /** Untrusted daemon operation detail, which may contain submitted configuration. */
  readonly providerDiagnostic: unknown;
  constructor(diagnostic: unknown) {
    super('LXD operation failed');
    this.providerDiagnostic = diagnostic;
  }
}

/** The accepted operation could not be observed conclusively. */
export class LxdWaitError extends Error {
  constructor(diagnostic?: string) {
    super('LXD operation wait failed');
    if (diagnostic !== undefined)
      Object.defineProperty(this, 'providerDiagnostic', { value: diagnostic, enumerable: true });
  }
}

/** A complete HTTP response and its optional instance version. */
export interface LxdHttpResponse {
  readonly status: number;
  readonly etag: string | undefined;
  readonly body: string;
}

/** Return the daemon's refusal only when the complete envelope excludes an operation. */
export function lxdRefusal(response: LxdHttpResponse): string | undefined {
  // LXD uses these statuses for refusals before applying the request; server errors may follow effects.
  // https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/instance_patch.go#L215-L231
  if (![400, 403, 404, 409, 412].includes(response.status)) return undefined;
  let envelope: unknown;
  try {
    envelope = JSON.parse(response.body);
  } catch {
    return undefined;
  }
  if (
    typeof envelope === 'object' &&
    envelope !== null &&
    'type' in envelope &&
    envelope.type === 'error' &&
    'error_code' in envelope &&
    envelope.error_code === response.status &&
    'error' in envelope &&
    typeof envelope.error === 'string' &&
    (!('operation' in envelope) || envelope.operation === '')
  )
    return envelope.error;
  return undefined;
}

/** Submit one mutation and confirm its operation, preserving uncertainty after acceptance. */
export async function writeLxd(
  exec: Exec,
  remote: LxdRemote,
  project: string,
  path: string,
  method: 'PUT' | 'POST' | 'PATCH' | 'DELETE',
  body?: string,
  timeoutMs?: number,
): Promise<void> {
  const response = await requestLxd(exec, remote, path, {
    method,
    ...(body === undefined ? {} : { body }),
  });
  if (response.status < 200 || response.status >= 300) {
    const refusal = lxdRefusal(response);
    if (refusal !== undefined)
      throw structuredRefusal(providerError('LXD refused the request', refusal));
    throw providerError('LXD request failed', response.body);
  }
  await waitLxdOperation(exec, remote, project, response.body, undefined, timeoutMs);
}

/** Parse final headers, skipping informational responses and rejecting transport failures. */
export function parseLxdHttpResponse(output: string, exitCode: number | null): LxdHttpResponse {
  if (exitCode !== 0 && exitCode !== 22) throw new Error('curl transport failed');
  let remaining = output;
  for (;;) {
    const end = remaining.indexOf('\r\n\r\n');
    if (end < 0) throw new Error('Invalid HTTP response');
    const lines = remaining.slice(0, end).split('\r\n');
    const match = /^HTTP\/\S+ ([1-5][0-9]{2})(?: |$)/.exec(lines.shift() ?? '');
    if (!match) throw new Error('Invalid HTTP status');
    const status = Number(match[1]);
    remaining = remaining.slice(end + 4);
    if (status >= 100 && status < 200) continue;
    const tags = lines.filter((line) => /^etag:/i.test(line));
    if (tags.length > 1) throw new Error('Ambiguous ETag');
    const etag = tags[0]?.slice(5).trim();
    if ((exitCode === 22) !== status >= 400) throw new Error('Inconsistent HTTP result');
    return { status, etag, body: remaining };
  }
}

/** Conditional updates require an exact version. Creation and lifecycle writes carry JSON only. */
type LxdWrite =
  | { readonly method?: undefined; readonly etag: string; readonly body: string }
  | { readonly method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; readonly body?: string };

/** Send a project-scoped request using a previously resolved remote. */
export async function requestLxd(
  exec: Exec,
  remote: LxdRemote,
  path: string,
  write?: LxdWrite,
  signal?: AbortSignal,
): Promise<LxdHttpResponse> {
  if (
    !(path.startsWith('/1.0/') || path.startsWith('/1.0?')) ||
    !new URL(path, 'http://lxd').searchParams.has('project')
  )
    throw new Error('Invalid project-scoped LXD path');
  // Reject wildcard and weak validators: neither identifies the exact version read.
  // LXD emits a quoted hash: https://github.com/canonical/lxd/blob/main/lxd/response/response.go#L224-L231
  const etag = write?.method === undefined ? write?.etag : undefined;
  if (etag !== undefined && !/^"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag))
    throw new Error('Invalid ETag');
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(60000);
  const request: Parameters<Exec>[0] = {
    command: 'curl',
    // Bound wrappers as well as curl, including descendants holding output pipes.
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    killSignal: 'SIGKILL',
    killProcessGroup: true,
    args: [
      '-q',
      '--silent',
      '--show-error',
      '--include',
      '--fail-with-body',
      '--suppress-connect-headers',
      // Bound each transport attempt and prevent curl's proxy environment from changing routing.
      '--connect-timeout',
      '10',
      '--max-time',
      '60',
      '--noproxy',
      '*',
      ...remote.curlArgs,
      ...(write
        ? [
            '--request',
            write.method ?? 'PATCH',
            ...(etag === undefined ? [] : ['--header', `If-Match: ${etag}`]),
            '--header',
            'Content-Type: application/json',
            ...(write.body === undefined ? [] : ['--data-binary', '@-']),
          ]
        : []),
      `${remote.baseUrl}${path}`,
    ],
    ...(write?.body === undefined ? {} : { stdin: write.body }),
  };
  const result = await (write ? dispatchMutation(() => exec(request)) : exec(request)).catch(
    (error: unknown) => {
      if (timeout.aborted && error === timeout.reason)
        throw markLibraryError(new LxdRequestTimeoutError(error));
      // A rejected write has already crossed the dispatch boundary; retain its exact cause.
      if (write) throw error;
      signal?.throwIfAborted();
      throw error;
    },
  );
  signal?.throwIfAborted();
  // Curl reports exit 28 for either its connection or total request timeout.
  if (timeout.aborted || result.exitCode === 28)
    throw markLibraryError(new LxdRequestTimeoutError());
  if (result.signal !== null)
    throw providerError('curl interrupted', result.stderr || result.signal);
  try {
    return parseLxdHttpResponse(result.stdout, result.exitCode);
  } catch (error) {
    if (error instanceof Error) throw withProviderDiagnostic(error, result.stderr);
    throw providerError('Invalid curl response', { error, stderr: result.stderr });
  }
}

/** Only a confirmed terminal status or daemon error settles the outcome. */
type Observation =
  | { readonly kind: 'success' | 'pending' | 'unknown' }
  | { readonly kind: 'failed'; readonly message: string };

/** Both endpoints return operation metadata. Error envelopes give no operation state. */
function classifyObservation(response: LxdHttpResponse | undefined): Observation {
  if (response?.status !== 200) return { kind: 'unknown' };

  let data: unknown;
  try {
    data = JSON.parse(response.body);
  } catch {
    return { kind: 'unknown' };
  }
  // LXD can flush HTTP 200 before emitting a deadline error envelope.
  if (
    typeof data !== 'object' ||
    data === null ||
    ('type' in data && data.type !== 'sync') ||
    !('metadata' in data) ||
    typeof data.metadata !== 'object' ||
    data.metadata === null ||
    !('status_code' in data.metadata)
  )
    return { kind: 'unknown' };

  const { status_code: status } = data.metadata;
  switch (status) {
    case 200:
      return { kind: 'success' };
    case 400:
    case 401:
      return {
        kind: 'failed',
        message:
          'err' in data.metadata && typeof data.metadata.err === 'string' && data.metadata.err
            ? data.metadata.err
            : `Operation ended with status ${String(status)}`,
      };
    case 100:
    case 103:
    case 104:
    case 105:
      return { kind: 'pending' };
    default:
      return { kind: 'unknown' };
  }
}

/** Observe the accepted operation on its original daemon without replaying the write. */
export async function waitLxdOperation(
  exec: Exec,
  remote: LxdRemote,
  project: string,
  body: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<void> {
  if (timeoutMs !== undefined) {
    const controller = new AbortController();
    // Integer milliseconds avoid losing interval deductions for very large finite values.
    let remaining = BigInt(Math.ceil(timeoutMs));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const schedule = (): void => {
      const interval = Number(remaining > 2_147_483_647n ? 2_147_483_647n : remaining);
      timeout = setTimeout(() => {
        remaining -= BigInt(interval);
        if (remaining <= 0n) controller.abort(markLibraryError(new LxdOperationDeadlineError()));
        else schedule();
      }, interval);
    };
    schedule();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      await waitLxdOperation(exec, remote, project, body, combined);
      return;
    } finally {
      clearTimeout(timeout);
    }
  }
  let response: unknown;
  try {
    response = JSON.parse(body);
  } catch (error) {
    throw providerError('Invalid LXD response', { body, error });
  }
  if (typeof response !== 'object' || response === null || !('type' in response))
    throw new Error('Invalid LXD response');
  if (response.type === 'sync') return;
  if (
    response.type !== 'async' ||
    !('operation' in response) ||
    typeof response.operation !== 'string'
  )
    throw new Error('Invalid LXD operation');
  const operation = /^\/(1\.0\/operations\/[A-Za-z0-9-]+)(?:\?project=([^&#]+))?$/.exec(
    response.operation,
  );
  if (!operation || (operation[2] !== undefined && operation[2] !== encodeURIComponent(project)))
    throw new Error('Invalid LXD operation');
  const waitPath = `/${operation[1] ?? ''}/wait?project=${encodeURIComponent(project)}&timeout=45`;
  const statusPath = `/${operation[1] ?? ''}?project=${encodeURIComponent(project)}`;
  const mutation = mutationInProgress();
  let path = waitPath;
  // Bound retry traffic even when the daemon responds immediately or the connection fails fast.
  let backoff = 25;
  let consecutiveNotFound = 0;
  for (;;) {
    const observed = mutation
      ? await requestLxd(exec, remote, path, undefined, signal)
      : await requestLxd(exec, remote, path, undefined, signal).catch(() => undefined);
    signal?.throwIfAborted();
    consecutiveNotFound = observed?.status === 404 ? consecutiveNotFound + 1 : 0;
    if (consecutiveNotFound >= 35) throw new Error('Operation HTTP 404');
    const outcome = classifyObservation(observed);
    if (outcome.kind === 'success') return;
    if (outcome.kind === 'failed')
      throw markLibraryError(new LxdCompletedOperationError(outcome.message));
    if (mutation && outcome.kind === 'unknown') {
      let diagnostic: string | undefined;
      try {
        const envelope: unknown = JSON.parse(observed?.body ?? '');
        if (
          typeof envelope === 'object' &&
          envelope !== null &&
          'type' in envelope &&
          envelope.type === 'error' &&
          'error' in envelope &&
          typeof envelope.error === 'string' &&
          envelope.error
        )
          diagnostic = envelope.error;
      } catch {
        /* An unreadable response has no attributable diagnostic. */
      }
      throw markLibraryError(new LxdWaitError(diagnostic));
    }

    path = path === waitPath && outcome.kind === 'unknown' ? statusPath : waitPath;
    await delay(backoff, undefined, { signal }).catch((error: unknown) => {
      signal?.throwIfAborted();
      throw error;
    });
    backoff = Math.min(backoff * 2, 1000);
  }
}
