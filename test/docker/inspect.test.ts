/**
 * Scripted helper reads on both hosts. Only Linux exercises a disposable Engine.
 * @see https://docs.python.org/3/library/os.path.html#os.path.realpath
 * @see https://github.com/moby/moby/blob/v27.5.1/api/swagger.yaml
 * @see https://docs.docker.com/reference/api/engine/
 * @see https://docs.kernel.org/admin-guide/cgroup-v2.html
 * @see https://www.rfc-editor.org/rfc/rfc9112#section-6.3
 */
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { inspectDockerNode } from '../../src/docker/inspect.js';
import { createLocalExec } from '../../src/exec.js';

let root: string;
beforeEach(async () => {
  if (process.env.GITHUB_ACTIONS !== 'true') {
    throw new Error('Requires the hosted Docker job');
  }
  // Keep scripted socket paths within the smaller Darwin sockaddr_un limit.
  root = await realpath(await mkdtemp(join(tmpdir(), 'cp-')));
  await mkdir(join(root, 'state'));
  await chmod(join(root, 'state'), 0o700);
});
afterEach(async () => {
  if (root) await rm(root, { force: true, recursive: true });
});

function options() {
  const python = process.env.DOCKER_TEST_PYTHON;
  if (!python) throw new Error('Missing test interpreter');
  return {
    exec: createLocalExec(),
    python,
    socket: join(root, 's'),
    stateDirectory: join(root, 'state'),
    timeoutMs: 10000,
  };
}

it.skipIf(process.platform !== 'linux')(
  'reads the pinned Engine on the minimum Python without preparing directories',
  async () => {
    const socket = process.env.DOCKER_TEST_SOCKET;
    if (!socket) throw new Error('Missing disposable Engine socket');
    const result = await inspectDockerNode({ ...options(), socket });
    expect(result.python).toMatch(/^3\.10\./);
    expect(result).toMatchObject({
      host: 'Linux',
      state: { kind: 'directory', owned: true, mode: 0o700 },
      engine: {
        status: 'observed',
        version: '29.10.1',
        os: 'linux',
        cgroupVersion: '2',
        runtime: 'runc',
        memoryLimit: true,
        cpuShares: true,
      },
    });
    if (!('engine' in result) || result.engine.status !== 'observed') {
      throw new Error('Expected live Engine observations');
    }
    expect(result.controllers).toEqual(expect.arrayContaining(['cpu', 'memory']));
    expect(result.engine.id).toMatch(/\S/);
    expect(await readdir(root)).toEqual(['state']);
    expect(await readdir(join(root, 'state'))).toEqual([]);
  },
);

/** Explicit framing makes truncation and ambiguous lengths reproducible on the wire. */
function response(body: string, status = 200) {
  return (
    'HTTP/1.1 ' +
    String(status) +
    ' Test\r\nContent-Type: application/json\r\nContent-Length: ' +
    String(Buffer.byteLength(body)) +
    '\r\n\r\n' +
    body
  );
}

const version = response(
  JSON.stringify({ Version: '27.5.1', MinAPIVersion: '1.9', ApiVersion: '1.100' }),
);
const info = JSON.stringify({
  ID: 'fixture',
  ServerVersion: '27.5.1',
  OSType: 'linux',
  Architecture: 'x86_64',
  CgroupVersion: '1',
  CgroupDriver: 'cgroupfs',
  DefaultRuntime: 'runc',
  RuncCommit: { ID: 'example' },
  SecurityOptions: ['name=rootless'],
  SwapLimit: false,
  IndexServerAddress: 'not for output',
});

/** One connection per response, with no redirect target and no reply on a stalled read. */
async function scripted(replies: string[], timeoutMs = 5000) {
  const paths: string[] = [];
  const input = options();
  const server = createServer((client) => {
    client.on('error', () => {
      /* The bounded reader can close early. */
    });
    let request = '';
    client.on('data', (data: Buffer) => {
      request += data.toString();
      if (!request.includes('\r\n\r\n')) return;
      paths.push(request.split('\r\n')[0] ?? '');
      const reply = replies[paths.length - 1];
      if (reply !== undefined) client.end(reply);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(input.socket, resolve);
  });
  try {
    return { result: await inspectDockerNode({ ...input, timeoutMs }), paths };
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
}

it('negotiates numerically, handles chunks, and distinguishes absent fields from false', async () => {
  const chunked =
    'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n' +
    Buffer.byteLength(info).toString(16) +
    '\r\n' +
    info +
    '\r\n0\r\n\r\n';
  const { result, paths } = await scripted([version, chunked]);
  if (process.platform === 'darwin') {
    expect(result).toMatchObject({ host: 'Darwin', controllers: null });
  }
  expect(paths).toEqual(['GET /version HTTP/1.1', 'GET /v1.47/info HTTP/1.1']);
  expect(result).toMatchObject({
    engine: {
      status: 'observed',
      id: 'fixture',
      cgroupVersion: '1',
      securityOptions: ['name=rootless'],
      runcCommit: 'example',
      memoryLimit: null,
      cpuShares: null,
      swapLimit: false,
    },
  });
  expect(JSON.stringify(result)).not.toContain('not for output');
});

it.each([
  [response('{"MinAPIVersion":"1.24","ApiVersion":"1.46","Version":"27"}'), 'unsupported-api'],
  [response('{"MinAPIVersion":"1.48","ApiVersion":"1.50","Version":"30"}'), 'unsupported-api'],
  [response('{"MinAPIVersion":"1.24","ApiVersion":"1.47x","Version":"27"}'), 'invalid-response'],
  [
    response('{"Version":"27","Version":"28","MinAPIVersion":"1.24","ApiVersion":"1.47"}'),
    'invalid-response',
  ],
  [version.slice(0, -1), 'invalid-response'],
  [version.replace('Content-Length:', 'Content-Length: 0\r\nContent-Length:'), 'invalid-response'],
  [
    version.replace('Content-Length:', 'Transfer-Encoding: chunked\r\nContent-Length:'),
    'invalid-response',
  ],
  [version + 'extra', 'invalid-response'],
  ['HTTP/1.1 200 OK\r\nContent-Length: 99999999\r\n\r\n', 'invalid-response'],
  [response('private details', 403), 'http'],
  [
    response('private details', 302).replace(
      'Content-Type:',
      'Location: /elsewhere\r\nContent-Type:',
    ),
    'http',
  ],
])('stops before info on incompatible version reply %#', async (reply, reason) => {
  const { result, paths } = await scripted([reply]);
  expect(paths).toEqual(['GET /version HTTP/1.1']);
  expect(result).toMatchObject({ engine: { status: 'unavailable', stage: 'version', reason } });
  expect(JSON.stringify(result)).not.toContain('private details');
});

it.each([
  response(info.replace('"fixture"', '""')),
  response(info.replace('"27.5.1"', '"28.0.0"')),
  response(info.replace('false', '"false"')),
  'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n',
])('rejects malformed or inconsistent daemon evidence %#', async (reply) => {
  const { result } = await scripted([version, reply]);
  expect(result).toMatchObject({
    engine: { status: 'unavailable', stage: 'info', reason: 'invalid-response' },
  });
});

it('reports missing paths and symlink ancestors without changing them', async () => {
  const alias = join(root, 'alias');
  await symlink(root, alias);
  expect(
    await inspectDockerNode({ ...options(), stateDirectory: join(alias, 'state') }),
  ).toMatchObject({
    state: { kind: 'symlink' },
    engine: { status: 'unavailable', stage: 'version', reason: 'socket' },
  });
  expect(
    await inspectDockerNode({ ...options(), stateDirectory: join(root, 'missing') }),
  ).toMatchObject({
    state: { kind: 'missing' },
  });
  expect((await readdir(root)).sort()).toEqual(['alias', 'state']);
});

it('bounds a stalled read even when the server never sends headers', async () => {
  await expect(scripted([], 500)).rejects.toMatchObject({ name: 'DockerTransportError' });
});
