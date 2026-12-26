/** HTTP framing retains the response ETag and distinguishes a rejected precondition. */
import { expect, it, vi } from 'vitest';
import {
  parseLxdHttpResponse,
  LxdRequestTimeoutError,
  requestLxd,
  waitLxdOperation,
  writeLxd,
} from '../../src/lxd/http.js';
import { createServer } from 'node:http';
import { createLocalExec } from '../../src/exec.js';
import { classifyInvocation } from '../../src/invocation-boundary.js';

it.each([true, false])(
  'uses the first observation limit (caller first: %s)',
  async (callerFirst) => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const reason = new Error('caller stopped observation');
      const result = waitLxdOperation(
        () =>
          Promise.resolve({
            exitCode: 0,
            signal: null,
            stderr: '',
            stdout: 'HTTP/1.1 200 OK\r\n\r\n{"metadata":{"status_code":103}}',
          }),
        { baseUrl: 'http://lxd', curlArgs: [] },
        'p',
        '{"type":"async","operation":"/1.0/operations/abc"}',
        controller.signal,
        100,
      );
      const caught = result.catch((error: unknown) => error);
      if (callerFirst) {
        await vi.advanceTimersByTimeAsync(50);
        controller.abort(reason);
        expect(await caught).toBe(reason);
      } else {
        await vi.advanceTimersByTimeAsync(100);
        expect(await caught).toMatchObject({ message: 'LXD operation observation timed out' });
        controller.abort(reason);
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

it('accepts a successful observation immediately before the deadline', async () => {
  vi.useFakeTimers();
  try {
    const result = waitLxdOperation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              exitCode: 0,
              signal: null,
              stderr: '',
              stdout: 'HTTP/1.1 200 OK\r\n\r\n{"metadata":{"status_code":200}}',
            });
          }, 99);
        }),
      { baseUrl: 'http://lxd', curlArgs: [] },
      'p',
      '{"type":"async","operation":"/1.0/operations/abc"}',
      undefined,
      100,
    );
    await vi.advanceTimersByTimeAsync(99);
    await expect(result).resolves.toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it.each([undefined, 100])('observes completion before deadline %s', async (timeout) => {
  vi.useFakeTimers();
  try {
    let calls = 0;
    const result = waitLxdOperation(
      () => {
        calls++;
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: `HTTP/1.1 200 OK\r\n\r\n{"metadata":{"status_code":${calls === 1 ? '103' : '200'}}}`,
        });
      },
      { baseUrl: 'http://lxd', curlArgs: [] },
      'p',
      '{"type":"async","operation":"/1.0/operations/abc"}',
      undefined,
      timeout,
    );
    await vi.advanceTimersByTimeAsync(25);
    await expect(result).resolves.toBeUndefined();
    expect(calls).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

it('does not expire a large finite deadline immediately', async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    const result = waitLxdOperation(
      () =>
        Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: 'HTTP/1.1 200 OK\r\n\r\n{"metadata":{"status_code":103}}',
        }),
      { baseUrl: 'http://lxd', curlArgs: [] },
      'p',
      '{"type":"async","operation":"/1.0/operations/abc"}',
      controller.signal,
      3_000_000_000,
    );
    const reason = new Error('caller stopped observation');
    const rejection = expect(result).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(100);
    controller.abort(reason);
    await rejection;
  } finally {
    vi.useRealTimers();
  }
});

it('stops observing a running operation at the configured deadline', async () => {
  vi.useFakeTimers();
  try {
    const requests: string[] = [];
    const result = waitLxdOperation(
      (request) => {
        requests.push(request.args?.at(-1) ?? '');
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: 'HTTP/1.1 200 OK\r\n\r\n{"metadata":{"status_code":103}}',
        });
      },
      { baseUrl: 'http://lxd', curlArgs: [] },
      'p',
      '{"type":"async","operation":"/1.0/operations/abc"}',
      undefined,
      100,
    );
    const rejection = expect(result).rejects.toThrow('LXD operation observation timed out');
    await vi.advanceTimersByTimeAsync(100);
    await rejection;
    expect(requests.every((path) => path.includes('/operations/abc/wait?'))).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('does not infer a timeout from daemon text', async () => {
  const diagnostic = 'context deadline exceeded: provider detail';
  await expect(
    waitLxdOperation(
      () =>
        Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: { status_code: 400, err: diagnostic } })}`,
        }),
      { baseUrl: 'http://lxd', curlArgs: [] },
      'p',
      '{"type":"async","operation":"/1.0/operations/abc"}',
    ),
  ).rejects.toMatchObject({ message: 'LXD operation failed', providerDiagnostic: diagnostic });
});

it('exposes the library timeout wording through the mutation boundary', async () => {
  await expect(
    classifyInvocation(
      'fixture.timeout',
      () =>
        requestLxd(
          () => Promise.resolve({ exitCode: 28, signal: null, stdout: '', stderr: 'curl detail' }),
          { baseUrl: 'http://lxd', curlArgs: [] },
          '/1.0/instances/x?project=p',
          { method: 'PUT' },
        ),
      (error): error is Error => error instanceof LxdRequestTimeoutError,
    ),
  ).rejects.toMatchObject({ outcome: 'indeterminate', message: 'LXD operation timed out' });
});

it('classifies a lost HTTP write reply at the public invocation boundary', async () => {
  const cause = new Error('provider-sentinel-42');
  const failure: unknown = await classifyInvocation('fixture.write', () =>
    requestLxd(
      () => Promise.reject(cause),
      { baseUrl: 'http://lxd', curlArgs: ['--unix-socket', '/tmp/lxd.socket'] },
      '/1.0/instances/x/state?project=p',
      { method: 'PUT', body: '{}' },
    ),
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({ outcome: 'indeterminate', message: 'Mutation failed', cause });
});

it('retains the executor rejection when a dispatched write is aborted', async () => {
  const controller = new AbortController();
  const rejection = new Error('client disconnected');
  const reason = new Error('caller cancelled');
  const failure: unknown = await classifyInvocation('fixture.write', () =>
    requestLxd(
      () => {
        controller.abort(reason);
        return Promise.reject(rejection);
      },
      { baseUrl: 'http://lxd', curlArgs: [] },
      '/1.0/instances/x/state?project=p',
      { method: 'PUT', body: '{}' },
      controller.signal,
    ),
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({ outcome: 'indeterminate', cause: rejection });
});

it('uses this invocation’s structured refusal as evidence before any effect', async () => {
  const failure: unknown = await classifyInvocation('fixture.write', () =>
    writeLxd(
      () =>
        Promise.resolve({
          exitCode: 22,
          signal: null,
          stderr: '',
          stdout:
            'HTTP/1.1 403 Forbidden\r\n\r\n{"type":"error","error_code":403,"error":"provider-sentinel-42"}',
        }),
      { baseUrl: 'http://lxd', curlArgs: [] },
      'p',
      '/1.0/instances/x/state?project=p',
      'PUT',
      '{}',
    ),
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({
    outcome: 'failed',
    cause: { providerDiagnostic: 'provider-sentinel-42' },
  });
});

// Use the fake clock for the same abortable delays used by operation observation.
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, _value: unknown, options: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      options.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          const error = new Error('The operation was aborted', { cause: options.signal?.reason });
          error.name = 'AbortError';
          reject(error);
        },
        { once: true },
      );
    }),
}));

it('backs off to a cap and stops promptly when aborted during a delay', async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    const reason = new Error('stop observing');
    let calls = 0;
    const result = waitLxdOperation(
      () => {
        calls++;
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: 'HTTP/1.1 200 OK\r\n\r\n{}',
        });
      },
      { baseUrl: 'http://lxd', curlArgs: [] },
      'p',
      '{"type":"async","operation":"/1.0/operations/abc"}',
      controller.signal,
    );
    const rejection = expect(result).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(0);
    for (const duration of [25, 50, 100, 200, 400, 800, 1000, 1000]) {
      const before = calls;
      await vi.advanceTimersByTimeAsync(duration - 1);
      expect(calls).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(before + 1);
    }
    controller.abort(reason);
    await rejection;
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toBe(9);
  } finally {
    vi.useRealTimers();
  }
});

it('can read the project-scoped server environment from the pinned endpoint', async () => {
  const calls: import('../../src/exec.js').ExecRequest[] = [];
  const result = await requestLxd(
    (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: 'HTTP/1.1 200 OK\r\n\r\n{"metadata":{}}',
      });
    },
    { baseUrl: 'http://lxd', curlArgs: ['--unix-socket', '/tmp/lxd.socket'] },
    '/1.0?project=p',
  );
  expect(result.status).toBe(200);
  expect(calls[0]?.args).toContain('http://lxd/1.0?project=p');
});

it('reads the final HTTP headers and body', () => {
  expect(
    parseLxdHttpResponse(
      'HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nETag: "abc"\r\n\r\n{"metadata":{}}',
      0,
    ),
  ).toEqual({ status: 200, etag: '"abc"', body: '{"metadata":{}}' });
});

it('distinguishes a 412 returned by curl fail-with-body', () => {
  expect(parseLxdHttpResponse('HTTP/1.1 412 Precondition Failed\r\n\r\n{}', 22)).toEqual({
    status: 412,
    etag: undefined,
    body: '{}',
  });
});

it('rejects transport errors and malformed headers', () => {
  expect(() => parseLxdHttpResponse('', 7)).toThrow();
  expect(() => parseLxdHttpResponse('bad\r\n\r\n{}', 0)).toThrow();
  expect(() =>
    parseLxdHttpResponse('HTTP/1.1 200 OK\r\nETag: a\r\nETag: b\r\n\r\n{}', 0),
  ).toThrow();
});

it('reports a curl transfer timeout as a transport failure', async () => {
  await expect(
    requestLxd(
      () =>
        Promise.resolve({
          exitCode: 28,
          signal: null,
          stdout: 'HTTP/1.1 200 OK\r\n',
          stderr: 'timed out',
        }),
      { baseUrl: 'http://lxd', curlArgs: [] },
      '/1.0/instances/a?project=p',
    ),
  ).rejects.toThrow('LXD operation timed out');
});

it('bounds a response that stalls after its headers', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.write('{');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    const local = createLocalExec();
    await expect(
      requestLxd(
        (request) => {
          const args = [...(request.args ?? [])];
          const index = args.indexOf('--max-time');
          expect(args[index + 1]).toBe('60');
          args[index + 1] = '0.2';
          return local({ ...request, args });
        },
        { baseUrl: `http://127.0.0.1:${String(address.port)}`, curlArgs: [] },
        '/1.0/instances/a?project=p',
      ),
    ).rejects.toThrow('LXD operation timed out');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
});

it('sends the configured authority to an ingress', async () => {
  let authority = '';
  const server = createServer((request, response) => {
    authority = request.headers.host ?? '';
    response.end('{}');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    const expected = `127.0.0.1:${String(address.port)}`;
    await requestLxd(
      createLocalExec(),
      { baseUrl: `http://${expected}`, curlArgs: [] },
      '/1.0/instances/a?project=p',
    );
    expect(authority).toBe(expected);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
});

it('sends the read version in a conditional PATCH through Exec', async () => {
  const calls: import('../../src/exec.js').ExecRequest[] = [];
  const result = await requestLxd(
    (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 22,
        signal: null,
        stdout: 'HTTP/1.1 412 Precondition Failed\r\n\r\n{}',
        stderr: '',
      });
    },
    { baseUrl: 'http://lxd', curlArgs: ['--unix-socket', '/tmp/lxd.socket'] },
    '/1.0/instances/a?project=p',
    { etag: '"version"', body: '{"config":{"limits.memory":"1"}}' },
  );
  expect(result.status).toBe(412);
  expect(calls[0]?.command).toBe('curl');
  expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
  expect(calls[0]?.killSignal).toBe('SIGKILL');
  expect(calls[0]?.killProcessGroup).toBe(true);
  expect(calls[0]?.args?.[0]).toBe('-q');
  expect(calls[0]?.args).toContain('If-Match: "version"');
  expect(calls[0]?.args).toContain('--noproxy');
  expect(calls[0]?.args).toContain('*');
  expect(calls[0]?.args).toContain('--connect-timeout');
  expect(calls[0]?.args).toContain('10');
  expect(calls[0]?.args).toContain('--max-time');
  expect(calls[0]?.args).toContain('60');
  expect(calls[0]?.args).toContain('http://lxd/1.0/instances/a?project=p');
  expect(calls[0]?.stdin).toBe('{"config":{"limits.memory":"1"}}');
});

it('sends a lifecycle write once through the resolved HTTP endpoint', async () => {
  const calls: import('../../src/exec.js').ExecRequest[] = [];
  const response = await requestLxd(
    (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 22,
        signal: null,
        stderr: '',
        stdout: 'HTTP/1.1 403 Forbidden\r\n\r\n{"type":"error","error_code":403,"error":"denied"}',
      });
    },
    { baseUrl: 'http://lxd', curlArgs: ['--unix-socket', '/tmp/lxd.socket'] },
    '/1.0/instances/pod/state?project=p',
    { method: 'PUT', body: '{"action":"stop"}' },
  );
  expect(response.status).toBe(403);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.args).toContain('PUT');
  expect(calls[0]?.stdin).toBe('{"action":"stop"}');
});

it('classifies an HTTP refusal before an operation is created', async () => {
  let calls = 0;
  await expect(
    classifyInvocation('fixture.write', () =>
      writeLxd(
        () => {
          calls++;
          return Promise.resolve({
            exitCode: 22,
            signal: null,
            stderr: '',
            stdout:
              'HTTP/1.1 403 Forbidden\r\n\r\n{"type":"error","error_code":403,"error":"refused"}',
          });
        },
        { baseUrl: 'http://lxd', curlArgs: [] },
        'p',
        '/1.0/instances/pod/state?project=p',
        'PUT',
        '{}',
      ),
    ),
  ).rejects.toMatchObject({
    outcome: 'failed',
    cause: { message: 'LXD refused the request', providerDiagnostic: 'refused' },
  });
  expect(calls).toBe(1);
});

it('treats a signalled client as indeterminate even with a complete-looking response', async () => {
  await expect(
    classifyInvocation('fixture.write', () =>
      writeLxd(
        () =>
          Promise.resolve({
            exitCode: 22,
            signal: 'SIGTERM',
            stderr: 'interrupted',
            stdout:
              'HTTP/1.1 403 Forbidden\r\n\r\n{"type":"error","error_code":403,"error":"refused"}',
          }),
        { baseUrl: 'http://lxd', curlArgs: [] },
        'p',
        '/1.0/instances/pod/state?project=p',
        'PUT',
        '{}',
      ),
    ),
  ).rejects.toMatchObject({ outcome: 'indeterminate' });
});

it('classifies a lost operation wait after acceptance as indeterminate', async () => {
  let calls = 0;
  const cause = new Error('wait lost');
  await expect(
    classifyInvocation('fixture.write', () =>
      writeLxd(
        () => {
          calls++;
          return calls === 1
            ? Promise.resolve({
                exitCode: 0,
                signal: null,
                stderr: '',
                stdout:
                  'HTTP/1.1 202 Accepted\r\n\r\n{"type":"async","operation":"/1.0/operations/abc"}',
              })
            : Promise.reject(cause);
        },
        { baseUrl: 'http://lxd', curlArgs: [] },
        'p',
        '/1.0/instances/pod/state?project=p',
        'PUT',
        '{}',
      ),
    ),
  ).rejects.toMatchObject({ outcome: 'indeterminate', cause });
  expect(calls).toBe(2);
});

it.each(['*', 'W/"version"', 'version', '"x\r\nInjected: yes"'])(
  'rejects unsafe ETag %s before a write',
  async (etag) => {
    let calls = 0;
    await expect(
      requestLxd(
        () => {
          calls++;
          throw new Error('unexpected');
        },
        { baseUrl: 'http://lxd', curlArgs: [] },
        '/1.0/instances/a?project=p',
        { etag, body: '{}' },
      ),
    ).rejects.toThrow('ETag');
    expect(calls).toBe(0);
  },
);

it('waits for an asynchronous operation in the same project', async () => {
  const calls: import('../../src/exec.js').ExecRequest[] = [];
  await waitLxdOperation(
    (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: 'HTTP/1.1 200 OK\r\n\r\n{"metadata":{"status_code":200,"err":""}}',
        stderr: '',
      });
    },
    { baseUrl: 'http://lxd', curlArgs: ['--unix-socket', '/tmp/lxd.socket'] },
    'p',
    '{"type":"async","operation":"/1.0/operations/abc"}',
  );
  expect(calls[0]?.args).toContain('http://lxd/1.0/operations/abc/wait?project=p&timeout=45');
});

it('accepts an operation URL qualified with the selected project', async () => {
  const calls: import('../../src/exec.js').ExecRequest[] = [];
  await waitLxdOperation(
    (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: 'HTTP/1.1 200 OK\r\n\r\n{"metadata":{"status_code":200}}',
      });
    },
    { baseUrl: 'http://lxd', curlArgs: [] },
    'p',
    '{"type":"async","operation":"/1.0/operations/abc?project=p"}',
  );
  expect(calls[0]?.args).toContain('http://lxd/1.0/operations/abc/wait?project=p&timeout=45');
});

it('disables ambient proxies for HTTPS requests', async () => {
  let args: readonly string[] = [];
  await requestLxd(
    (request) => {
      args = request.args ?? [];
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: 'HTTP/1.1 200 OK\r\n\r\n{}',
        stderr: '',
      });
    },
    { baseUrl: 'https://example.test', curlArgs: [] },
    '/1.0/instances/a?project=p',
  );
  expect(args).toContain('--noproxy');
  expect(args).toContain('*');
});

it('reports an operation failure', async () => {
  await expect(
    waitLxdOperation(
      () =>
        Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: 'HTTP/1.1 200 OK\r\n\r\n{"metadata":{"status_code":400,"err":"denied"}}',
          stderr: '',
        }),
      { baseUrl: 'http://lxd', curlArgs: [] },
      'p',
      '{"type":"async","operation":"/1.0/operations/abc"}',
    ),
  ).rejects.toMatchObject({ message: 'LXD operation failed', providerDiagnostic: 'denied' });
});

/** Exercise the same observation contract through both daemon endpoints. */
const observationOutcomes = [
  { name: 'pending', body: '{"metadata":{"status_code":103}}' },
  { name: 'transport timeout', exitCode: 28 },
  { name: 'connection failure', exitCode: 7 },
  { name: 'executor rejection', throws: true },
  {
    name: 'daemon deadline',
    body: '{"type":"error","error":"context deadline exceeded","error_code":500}',
  },
  {
    name: 'error envelope with terminal metadata',
    body: '{"type":"error","metadata":{"status_code":200}}',
  },
  { name: 'server failure', status: 503, body: '{"metadata":{"status_code":200}}' },
  { name: 'other client error', status: 403 },
  { name: 'malformed HTTP', raw: 'invalid HTTP' },
  { name: 'malformed JSON', body: '{' },
  { name: 'missing status', body: '{"metadata":{}}' },
  { name: 'wrong status type', body: '{"metadata":{"status_code":"200"}}' },
  { name: 'unknown status code', body: '{"metadata":{"status_code":999}}' },
  { name: 'success', body: '{"metadata":{"status_code":200}}', stop: 'success' },
  { name: 'failure', body: '{"metadata":{"status_code":400,"err":"denied"}}', stop: 'denied' },
  {
    name: 'cancellation',
    body: '{"metadata":{"status_code":401,"err":"cancelled"}}',
    stop: 'cancelled',
  },
  { name: 'proxy 404', status: 404, body: '<html>not found</html>' },
  { name: 'malformed 404 envelope', status: 404, body: '{"type":"error","error_code":404}' },
  { name: 'generic 404', status: 404, body: '{}' },
  {
    name: 'generic JSON 404',
    status: 404,
    body: '{"type":"error","error_code":404,"error":"not found"}',
  },
  { name: 'caller abort', abort: true, stop: 'caller abort' },
];

it.each(
  (['wait', 'status'] as const).flatMap((kind) =>
    observationOutcomes.map((outcome) => ({ kind, ...outcome })),
  ),
)('observes a $kind response with $name', async (outcome) => {
  const operation = '/1.0/operations/abc';
  const status = `http://lxd${operation}?project=p`;
  const wait = `http://lxd${operation}/wait?project=p&timeout=45`;
  const prefix = outcome.kind === 'wait' ? [] : [wait];
  const paths: (string | undefined)[] = [];
  const controller = new AbortController();
  const abortReason = new Error('caller abort');
  const result = waitLxdOperation(
    (request) => {
      paths.push(request.args?.at(-1));
      const reply = (
        body: string,
        httpStatus = 200,
        exitCode = httpStatus >= 400 ? 22 : 0,
        raw?: string,
      ) =>
        Promise.resolve({
          stdout: raw ?? `HTTP/1.1 ${String(httpStatus)} Response\r\n\r\n${body}`,
          exitCode,
          signal: null,
          stderr: '',
        });
      if (paths.length <= prefix.length)
        return reply('{"type":"error","error":"context deadline exceeded","error_code":500}');
      if (paths.length > prefix.length + 1) return reply('{"metadata":{"status_code":200}}');
      if (outcome.abort) controller.abort(abortReason);
      if (outcome.throws) return Promise.reject(new Error('executor failed'));
      return reply(outcome.body ?? '{}', outcome.status, outcome.exitCode, outcome.raw);
    },
    { baseUrl: 'http://lxd', curlArgs: [] },
    'p',
    JSON.stringify({ type: 'async', operation }),
    controller.signal,
  );

  if (outcome.abort) await expect(result).rejects.toBe(abortReason);
  else if (outcome.stop && outcome.stop !== 'success')
    await expect(result).rejects.toMatchObject({
      message: 'LXD operation failed',
      providerDiagnostic: outcome.stop,
    });
  else await expect(result).resolves.toBeUndefined();

  const next = outcome.kind === 'status' || outcome.name === 'pending' ? wait : status;
  expect(paths).toEqual([
    ...prefix,
    outcome.kind === 'status' ? status : wait,
    ...(outcome.stop ? [] : [next]),
  ]);
});

it.each([
  '<html>missing</html>',
  '{"type":"error","error_code":404,"error":"Operation not found"}',
])('requires persistent 404 responses regardless of body: %s', async (body) => {
  vi.useFakeTimers();
  try {
    let calls = 0;
    const result = waitLxdOperation(
      () => {
        calls++;
        return Promise.resolve({
          exitCode: 22,
          signal: null,
          stderr: '',
          stdout: `HTTP/1.1 404 Not Found\r\n\r\n${body}`,
        });
      },
      { baseUrl: 'http://lxd', curlArgs: [] },
      'p',
      '{"type":"async","operation":"/1.0/operations/abc"}',
    );
    const rejection = expect(result).rejects.toThrow('404');
    await vi.advanceTimersByTimeAsync(30000);
    expect(calls).toBeGreaterThan(1);
    await vi.advanceTimersByTimeAsync(5000);
    await rejection;
    expect(calls).toBe(35);
  } finally {
    vi.useRealTimers();
  }
});

it('resets the consecutive 404 count after a different observation', async () => {
  vi.useFakeTimers();
  try {
    let calls = 0;
    const result = waitLxdOperation(
      () => {
        calls++;
        const status = calls === 30 || calls === 64 ? 200 : 404;
        const body = calls === 64 ? '{"metadata":{"status_code":200}}' : '{}';
        return Promise.resolve({
          exitCode: status === 404 ? 22 : 0,
          signal: null,
          stderr: '',
          stdout: `HTTP/1.1 ${String(status)} Response\r\n\r\n${body}`,
        });
      },
      { baseUrl: 'http://lxd', curlArgs: [] },
      'p',
      '{"type":"async","operation":"/1.0/operations/abc"}',
    );
    const completion = expect(result).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(70000);
    await completion;
    expect(calls).toBe(64);
  } finally {
    vi.useRealTimers();
  }
});
