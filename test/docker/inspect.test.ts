/**
 * Scripted helper reads on both hosts. Only Linux exercises a disposable Engine.
 * @see https://docs.python.org/3/library/os.path.html#os.path.realpath
 * @see https://github.com/moby/moby/blob/v27.5.1/api/swagger.yaml
 * @see https://docs.docker.com/reference/api/engine/
 * @see https://docs.kernel.org/admin-guide/cgroup-v2.html
 * @see https://www.rfc-editor.org/rfc/rfc9112#section-6.3
 */
import { inject } from '../support/docker-injection.js';
import { spawn } from 'node:child_process';
import { writeFile, chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { dockerScope } from '../../src/docker/scope.js';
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
    expect(result.engine.id).toBe(process.env.DOCKER_TEST_ID);
    const scope = dockerScope({
      ...options(),
      socket,
      stateDirectory: '/run/pod-private/state',
      namespace: 'fixture',
      daemonId: result.engine.id,
    });
    expect(await scope.list()).toEqual([]);
    expect(await scope.get('absent')).toBeUndefined();
    expect(await scope.pendingOperations('absent')).toEqual({ pending: false, skipped: 0 });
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

/** Keep both replies on one connection, with no redirect target and no reply on a stalled read. */
async function scripted(replies: string[], timeoutMs = 5000, keep = false) {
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
      request = request.trimStart();
      paths.push(request.split('\r\n')[0] ?? '');
      const reply = replies[paths.length - 1];
      request = '';
      if (reply !== undefined) {
        if (keep || paths.length < replies.length) client.write(reply);
        else client.end(reply);
      }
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
  [response('hello', 403).slice(0, -4), 'invalid-response'],
  [version.replace('Content-Type:', 'X-Test: \x01\r\nContent-Type:'), 'invalid-response'],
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
  response(info.replace('["name=rootless"]', '{}')),
  response(info.replace('fixture', '\\ud800')),
  response(info.replace('cgroupfs', '\\u0001')),
  ...['2;ext=yes\r\n{}\r\n0\r\n\r\n', '2\r\n{}\r\n0\r\nTrailer: x\r\n\r\n'].map(
    (body) =>
      'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n' +
      body,
  ),
  'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n' +
    Buffer.byteLength(info).toString(16) +
    '\r\n' +
    info +
    '\r\n',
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
it('consumes interim responses and completes without EOF', async () => {
  expect(
    (await scripted(['HTTP/1.1 103 Early Hints\r\n\r\n' + version, response(info)], 2000, true))
      .result,
  ).toMatchObject({ engine: { status: 'observed' } });
});
it('never accepts a same-version replacement at the socket path', async () => {
  const input = options();
  const replacement = createServer((client) => client.end(response(info)));
  const first = createServer((client) =>
    client.once('data', () => {
      first.close();
      replacement.listen(input.socket, () => client.end(version));
    }),
  );
  await new Promise<void>((resolve) => first.listen(input.socket, resolve));
  try {
    expect(await inspectDockerNode(input)).toMatchObject({ engine: { status: 'unavailable' } });
  } finally {
    replacement.close();
  }
});
it('stops at dangling and alias ancestors before looking for a missing child', async () => {
  for (const target of [root, join(root, 'absent')]) {
    const alias = join(root, target === root ? 'alias' : 'dangling');
    await symlink(target, alias);
    expect(
      await inspectDockerNode({ ...options(), stateDirectory: join(alias, 'missing') }),
    ).toMatchObject({ state: { kind: 'symlink' } });
  }
});
it.each([true, false])(
  'node alarm survives inherited masking and disabled cancellation, open input %s',
  async (open) => {
    const input = options();
    const server = createServer((client) => client.resume());
    await new Promise<void>((resolve) => server.listen(input.socket, resolve));
    try {
      let exit: Promise<NodeJS.Signals | null> | undefined;
      await expect(
        inspectDockerNode({
          ...input,
          timeoutMs: 500,
          exec: (r) => {
            const child = spawn(input.python, [
              '-I',
              '-S',
              '-c',
              'import os,signal,sys;signal.pthread_sigmask(signal.SIG_BLOCK,[signal.SIGALRM]);os.execv(sys.executable,[sys.executable]+sys.argv[1:])',
              ...(r.args ?? []),
            ]);
            if (!open) child.stdin.end(r.stdin);
            exit = new Promise((resolve) =>
              child.once('exit', (_, sig) => {
                resolve(sig);
              }),
            );
            const timer = setTimeout(() => child.kill('SIGKILL'), 2500);
            child.once('exit', () => {
              clearTimeout(timer);
            });
            return new Promise(() => {});
          },
        }),
      ).rejects.toThrow();
      expect(await exit).toBe('SIGALRM');
    } finally {
      server.close();
    }
  },
);
it.skipIf(process.platform !== 'linux')(
  'rejects regular files and symlinks as controller evidence',
  async () => {
    const input = options();
    const file = join(root, 'controllers');
    await writeFile(file, 'cpu memory');
    const link = join(root, 'alias');
    await symlink('/sys/fs/cgroup/cgroup.controllers', link);
    for (const path of [file, link]) {
      const result = await inspectDockerNode({
        ...input,
        exec: (req) =>
          input.exec({
            ...req,
            args: inject(req, path, (arg) =>
              arg.replace(
                "'/sys/fs/cgroup/cgroup.controllers'",
                '(__hit__() or ' + JSON.stringify(path) + ')',
              ),
            ),
          }),
      });
      expect(result).toMatchObject({ controllers: null });
    }
  },
);
it.each([true, false])(
  'refuses non-plain chunks even with valid Engine JSON %s',
  async (extension) => {
    const chunk =
      'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n' +
      Buffer.byteLength(info).toString(16) +
      (extension ? ';test=yes' : '') +
      '\r\n' +
      info +
      '\r\n0\r\n' +
      (extension ? '' : 'Trailer: x\r\n') +
      '\r\n';
    expect((await scripted([version, chunk])).result).toMatchObject({
      engine: { reason: 'invalid-response' },
    });
  },
);
it.each([
  version + response(info),
  version.replace('Content-Type:', 'Connection: keep-alive, ClOsE\r\nContent-Type:'),
])('refuses reuse before sending info %#', async (first) => {
  const { result, paths } = await scripted([first, response(info)]);
  expect(paths).toEqual(['GET /version HTTP/1.1']);
  expect(result).toMatchObject({ engine: { status: 'unavailable' } });
});

it('reports incompatible API bounds even when the server requests closure', async () => {
  const reply = response(
    JSON.stringify({ Version: '27', MinAPIVersion: '1.24', ApiVersion: '1.46' }),
  ).replace('Content-Type:', 'Connection: close\r\nContent-Type:');
  const { result, paths } = await scripted([reply]);
  expect(paths).toEqual(['GET /version HTTP/1.1']);
  expect(result).toMatchObject({
    engine: {
      status: 'unavailable',
      stage: 'version',
      reason: 'unsupported-api',
      minimumApi: '1.24',
      maximumApi: '1.46',
    },
  });
});

it('treats 304 representation length as metadata on a persistent connection', async () => {
  const { result } = await scripted(
    ['HTTP/1.1 304 Not Modified\r\nContent-Length: 1000\r\n\r\n'],
    2000,
    true,
  );
  expect(result).toMatchObject({
    engine: { status: 'unavailable', reason: 'http', httpStatus: 304 },
  });
});
