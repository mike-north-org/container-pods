/** A damaged HTTP exchange never becomes a complete response, a confirmed write or a refusal. */
import { describe, expect, it } from 'vitest';
import { createServer } from 'node:net';
import { createLocalExec, type Exec } from '../../src/exec.js';
import {
  lxdRefusal,
  parseLxdHttpResponse,
  requestLxd,
  writeLxd,
  type LxdHttpResponse,
} from '../../src/lxd/http.js';
import { forEachCase } from '../support/seeded-cases.js';

const remote = { baseUrl: 'http://lxd', curlArgs: [] };
const canary = 'private-canary';
const byteOffsets = (text: string) => Array.from({ length: Buffer.byteLength(text) }, (_, n) => n);
const cut = (text: string, end: number) => Buffer.from(text).subarray(0, end).toString();

describe('truncated LXD responses', () => {
  // The body imitates headers and separators, and ends in a multibyte character's object.
  const body = JSON.stringify({
    type: 'sync',
    metadata: { note: `ETag: "body"\r\n\r\nHTTP/1.1 500 é ${canary}` },
  });
  const complete = `HTTP/1.1 100 Continue\r\nETag: "interim"\r\n\r\nHTTP/1.1 200 OK\r\nETag: "v1"\r\nContent-Type: application/json\r\n\r\n${body}`;

  it('keeps headers intact or rejects at every byte offset', async () => {
    expect(parseLxdHttpResponse(complete, 0)).toEqual({ status: 200, etag: '"v1"', body });
    await forEachCase(byteOffsets(complete), (end) => {
      let response: LxdHttpResponse;
      try {
        response = parseLxdHttpResponse(cut(complete, end), 0);
      } catch (error) {
        expect((error as Error).message).toMatch(/^Invalid HTTP (?:response|status)$/);
        return;
      }
      expect(response).toMatchObject({ status: 200, etag: '"v1"' });
      expect(() => void JSON.parse(response.body)).toThrow();
    });
  });

  it('never confirms a write from a prefix of its response', async () => {
    const respond =
      (stdout: string, exitCode: number): Exec =>
      () =>
        Promise.resolve({ exitCode, signal: null, stdout, stderr: canary });
    const write = (exec: Exec) =>
      writeLxd(exec, remote, 'work', '/1.0/instances/a?project=work', 'DELETE');
    await expect(write(respond(complete, 0))).resolves.toBeUndefined();
    await forEachCase(byteOffsets(complete), async (end) => {
      const error: unknown = await write(respond(cut(complete, end), 0)).catch(
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain(canary);
    });
    // Curl's partial-transfer status overrides output that happens to look complete.
    await expect(write(respond(complete, 18))).rejects.toThrow('curl transport failed');
  });

  it('never treats a prefix of an error response as proof that a write had no effect', async () => {
    const refusal = JSON.stringify({ type: 'error', error_code: 409, error: 'é busy' });
    const response = `HTTP/1.1 409 Conflict\r\n\r\n${refusal}`;
    expect(lxdRefusal(parseLxdHttpResponse(response, 22))).toBe('é busy');
    const start = response.length - refusal.length;
    await forEachCase(
      byteOffsets(response).filter((end) => end >= start),
      (end) => {
        expect(lxdRefusal(parseLxdHttpResponse(cut(response, end), 22))).toBeUndefined();
      },
    );
  });
});

it('rejects framing disagreements reported by the real HTTP client', async () => {
  const json = '{"type":"sync"}';
  const size = json.length;
  const head = 'HTTP/1.1 200 OK\r\nConnection: close\r\n';
  const chunked = `${head}Transfer-Encoding: chunked\r\n\r\n`;
  const responses = new Map([
    ['complete', `${head}Content-Length: ${String(size)}\r\n\r\n${json}`],
    ['complete-chunked', `${chunked}${size.toString(16)}\r\n${json}\r\n0\r\n\r\n`],
    ['short-body', `${head}Content-Length: ${String(size + 1)}\r\n\r\n${json}`],
    ['missing-last-chunk', `${chunked}${size.toString(16)}\r\n${json}\r\n`],
    ['short-chunk', `${chunked}${(size + 5).toString(16)}\r\n${json}`],
    ['invalid-chunk-size', `${chunked}zz\r\n${json}\r\n0\r\n\r\n`],
  ]);
  const server = createServer((socket) => {
    socket.on('error', () => undefined);
    socket.once('data', (request) => {
      const name = /\/1\.0\/([a-z-]+)/.exec(request.toString())?.[1] ?? '';
      socket.end(responses.get(name) ?? '');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    const local = { baseUrl: `http://127.0.0.1:${String(address.port)}`, curlArgs: [] };
    await forEachCase(responses.keys(), async (name) => {
      const read = requestLxd(createLocalExec(), local, `/1.0/${name}?project=work`);
      if (name.startsWith('complete')) expect((await read).body).toBe(json);
      else await expect(read).rejects.toThrow('curl transport failed');
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
