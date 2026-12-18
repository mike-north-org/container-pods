/** HTTP framing retains the response ETag and distinguishes a rejected precondition. */
import { expect, it } from 'vitest';
import { parseLxdHttpResponse, requestLxd, waitLxdOperation } from '../../src/lxd/http.js';
import { createServer } from 'node:http';
import { createLocalExec } from '../../src/exec.js';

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
  ).rejects.toThrow('transport failed');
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
    ).rejects.toThrow('transport failed');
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
  ).rejects.toThrow('denied');
});
