/**
 * Exercise real helper processes against controlled Engine observations.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 * @see https://docs.python.org/3/library/fcntl.html#fcntl.flock
 */
import { mkdtemp, realpath, rm, readdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { dockerScope } from '../../src/docker/scope.js';
import { createLocalExec } from '../../src/exec.js';

it('isolates overrides across replacement, serializes writers and observes exact transitions', async () => {
  const python = process.env.DOCKER_TEST_PYTHON;
  if (!python || process.env.GITHUB_ACTIONS !== 'true') throw Error('Hosted helper required');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cp-')));
  const config = {
    python,
    exec: createLocalExec(),
    socket: join(root, 's'),
    stateDirectory: root,
    namespace: 'NS',
    daemonId: 'fixture',
    timeoutMs: 5000,
    exclusive: true,
  };
  let id = 'a'.repeat(64);
  const name = '/cp.NS.A';
  const labels = {
    'org.container-pods.schema': '1',
    'org.container-pods.namespace': 'NS',
    'org.container-pods.name': 'A',
    'org.container-pods.generation': 'f'.repeat(32),
    'org.container-pods.metadata': '{"base":"initial"}',
  };
  let status = 'created';
  let hold = false,
    stall = false,
    stalled = false;
  let entered = () => {};
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = createServer((client) => {
    let data = '';
    client.on('data', (chunk: Buffer) => {
      data += chunk.toString();
      if (!data.includes('\r\n\r\n')) return;
      const path = data.split(' ')[1] ?? '';
      data = '';
      const routes: Record<string, unknown> = {
        '/version': { Version: '27', MinAPIVersion: '1.24', ApiVersion: '1.47' },
        '/v1.47/info': {
          ID: 'fixture',
          ServerVersion: '27',
          OSType: 'linux',
          OperatingSystem: 'Linux',
          Architecture: 'x86_64',
          CgroupVersion: '2',
          DefaultRuntime: 'runc',
          SecurityOptions: [],
        },
        '/v1.47/containers/json?all=1': [{ Names: [name], Id: id, Labels: labels }],
        ['/v1.47/containers/' + id + '/json']: {
          Name: name,
          Id: id,
          Config: { Labels: labels },
          State: {
            Status: status,
            Running: status === 'restarting',
            Paused: false,
            Restarting: status === 'restarting',
            Dead: false,
          },
        },
      };
      const body = JSON.stringify(routes[path] ?? null);
      function send() {
        client.write(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ' +
            String(Buffer.byteLength(body)) +
            '\r\n\r\n' +
            body,
        );
      }
      if (stall && path.endsWith('/json')) {
        stalled = true;
        return;
      }
      if (hold && path.endsWith('/json')) {
        entered();
        void gate.then(send);
      } else send();
    });
  });
  try {
    await new Promise<void>((resolve, reject) =>
      server.once('error', reject).listen(config.socket, resolve),
    );
    const scope = dockerScope(config);
    expect(await scope.list()).toMatchObject([{ name: 'A', status: 'stopped', instanceId: id }]);
    expect(await scope.get('B')).toBeUndefined();
    expect(await readdir(root)).toEqual(['s']);
    if (process.platform === 'linux') {
      hold = true;
      const write = scope.setMetadata('A', { a: '1' });
      await Promise.race([waiting, write]);
      const second = scope.setMetadata('A', { b: '2' });
      try {
        expect(await scope.pendingOperations('A')).toEqual({ pending: true, skipped: 0 });
        expect(await scope.pendingOperations('B')).toEqual({ pending: false, skipped: 0 });
      } finally {
        release();
        hold = false;
        await Promise.all([write, second]);
      }
      expect((await scope.get('A'))?.metadata).toEqual({ base: 'initial', a: '1', b: '2' });
      // Expire inside locked inspect before publication.
      stall = true;
      await expect(
        dockerScope({ ...config, timeoutMs: 1500 }).setMetadata('A', { a: 'lost' }),
      ).rejects.toThrow();
      expect(stalled).toBe(true);
      stall = false;
      expect((await scope.get('A'))?.metadata).toEqual({ base: 'initial', a: '1', b: '2' });
      id = 'b'.repeat(64);
      expect((await scope.get('A'))?.metadata).toEqual({ base: 'initial' });
    }
    status = 'future';
    expect((await scope.get('A'))?.status).toBe('other');
    await expect(scope.pendingOperations('A')).rejects.toThrow();
    status = 'restarting';
    expect(await scope.pendingOperations('A')).toEqual({ pending: true, skipped: 0 });
    labels['org.container-pods.name'] = 'B';
    await expect(scope.list()).rejects.toThrow();
  } finally {
    release();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
