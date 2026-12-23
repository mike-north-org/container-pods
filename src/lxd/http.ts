/** Send bounded LXD HTTP requests and observe daemon operations. */
import type { Exec } from '../exec.js';
import type { LxdRemote } from './remote.js';

/** A single request exhausted its time budget. A wait can be retried without replaying the write. */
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

/** Wait for the server's operation rather than treating acceptance as success. */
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
  const path = `${response.operation}/wait?project=${encodeURIComponent(project)}&timeout=45`;
  const statusPath = `${response.operation}?project=${encodeURIComponent(project)}`;
  for (;;) {
    let waited: LxdHttpResponse;
    try {
      waited = await requestLxd(exec, remote, path, undefined, signal);
    } catch (error) {
      // Losing a wait window leaves the same operation available for observation.
      if (error instanceof LxdRequestTimeoutError) continue;
      throw error;
    }
    if (waited.status !== 200) throw new Error(`Operation wait HTTP ${String(waited.status)}`);
    let data: unknown = JSON.parse(waited.body);
    // A wait deadline and an operation failure can carry the same error; inspect
    // the operation before deciding. LXD renders this error after flushing HTTP 200:
    // https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/operations.go#L928-L961
    // https://github.com/canonical/lxd/blob/lxd-6.0.0/lxd/operations.go
    if (
      typeof data === 'object' &&
      data !== null &&
      'type' in data &&
      data.type === 'error' &&
      'error' in data &&
      data.error === 'context deadline exceeded' &&
      'error_code' in data &&
      data.error_code === 500
    ) {
      const statusResponse = await requestLxd(exec, remote, statusPath, undefined, signal);
      if (statusResponse.status !== 200)
        throw new Error(`Operation status HTTP ${String(statusResponse.status)}`);
      data = JSON.parse(statusResponse.body) as unknown;
    }
    if (
      typeof data !== 'object' ||
      data === null ||
      ('type' in data && data.type === 'error') ||
      !('metadata' in data) ||
      typeof data.metadata !== 'object' ||
      data.metadata === null ||
      !('status_code' in data.metadata)
    )
      throw new Error('Invalid operation result');
    const { status_code: status } = data.metadata;
    if (status === 200) return;
    // Created, running, canceling, and pending operations can still change state.
    if (status === 100 || status === 103 || status === 104 || status === 105) continue;
    throw new Error(
      'err' in data.metadata ? String(data.metadata.err) : 'Invalid operation result',
    );
  }
}
