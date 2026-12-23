/** Send bounded LXD HTTP requests and observe daemon operations. */
import { setTimeout as delay } from 'node:timers/promises';
import type { Exec } from '../exec.js';
import type { LxdRemote } from './remote.js';

/** A single HTTP request exhausted its time budget. */
class LxdRequestTimeoutError extends Error {
  constructor() {
    super('curl transport failed: request timed out');
  }
}

/** A complete HTTP response and its optional instance version. */
export interface LxdHttpResponse {
  readonly status: number;
  readonly etag: string | undefined;
  readonly body: string;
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
  | { readonly method: 'POST' | 'PUT'; readonly body: string };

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
  const result = await exec({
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
            '--data-binary',
            '@-',
          ]
        : []),
      `${remote.baseUrl}${path}`,
    ],
    ...(write ? { stdin: write.body } : {}),
  }).catch((error: unknown) => {
    signal?.throwIfAborted();
    if (timeout.aborted && error === timeout.reason) throw new LxdRequestTimeoutError();
    throw error;
  });
  signal?.throwIfAborted();
  // Curl reports exit 28 for either its connection or total request timeout.
  if (timeout.aborted || result.exitCode === 28) throw new LxdRequestTimeoutError();
  return parseLxdHttpResponse(result.stdout, result.exitCode);
}

/** Only a confirmed terminal status or daemon error settles the outcome. */
type Observation =
  | { readonly kind: 'success' | 'pending' | 'unknown' }
  | { readonly kind: 'failed' | 'gone'; readonly message: string };

/** Both endpoints return operation metadata. Error envelopes give no operation state. */
function classifyObservation(response: LxdHttpResponse | undefined): Observation {
  if (response?.status !== 200 && response?.status !== 404) return { kind: 'unknown' };

  let data: unknown;
  try {
    data = JSON.parse(response.body);
  } catch {
    return { kind: 'unknown' };
  }
  // A proxy's 404 does not establish that the daemon has forgotten the operation.
  if (response.status === 404) {
    if (
      typeof data === 'object' &&
      data !== null &&
      'type' in data &&
      data.type === 'error' &&
      'error_code' in data &&
      data.error_code === 404 &&
      'error' in data &&
      typeof data.error === 'string' &&
      data.error.length > 0
    )
      return { kind: 'gone', message: 'Operation HTTP 404' };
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
): Promise<void> {
  const response: unknown = JSON.parse(body);
  if (typeof response !== 'object' || response === null || !('type' in response))
    throw new Error('Invalid LXD response');
  if (response.type === 'sync') return;
  if (
    response.type !== 'async' ||
    !('operation' in response) ||
    typeof response.operation !== 'string' ||
    !/^\/1\.0\/operations\/[A-Za-z0-9-]+$/.test(response.operation)
  )
    throw new Error('Invalid LXD operation');
  const waitPath = `${response.operation}/wait?project=${encodeURIComponent(project)}&timeout=45`;
  const statusPath = `${response.operation}?project=${encodeURIComponent(project)}`;
  let path = waitPath;
  // Bound retry traffic even when the daemon responds immediately or the connection fails fast.
  let backoff = 25;
  for (;;) {
    const observed = await requestLxd(exec, remote, path, undefined, signal).catch(() => undefined);
    signal?.throwIfAborted();
    const outcome = classifyObservation(observed);
    if (outcome.kind === 'success') return;
    if (outcome.kind === 'failed' || outcome.kind === 'gone') throw new Error(outcome.message);

    // Probe status when a wait yields no state, then open a fresh wait window if still unresolved.
    path = path === waitPath && outcome.kind === 'unknown' ? statusPath : waitPath;
    await delay(backoff, undefined, { signal }).catch((error: unknown) => {
      signal?.throwIfAborted();
      throw error;
    });
    backoff = Math.min(backoff * 2, 1000);
  }
}
