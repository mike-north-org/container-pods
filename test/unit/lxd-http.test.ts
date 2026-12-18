/** HTTP framing retains the response ETag and distinguishes a rejected precondition. */
import { expect, it } from 'vitest';
import { parseLxdHttpResponse, requestLxd, waitLxdOperation } from '../../src/lxd/http.js';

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
  expect(calls[0]?.args?.[0]).toBe('-q');
  expect(calls[0]?.args).toContain('If-Match: "version"');
  expect(calls[0]?.args).toContain('--noproxy');
  expect(calls[0]?.args).toContain('*');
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
  expect(calls[0]?.args).toContain('http://lxd/1.0/operations/abc/wait?project=p');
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
