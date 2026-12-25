/**
 * Scripted Engine framing and graceful signal deadlines.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 * @see https://docs.python.org/3/library/signal.html#signal.setitimer
 */
import { inject } from '../support/docker-injection.js';
import { createServer } from 'node:net';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { dockerLifecycle } from '../../src/docker/lifecycle.js';

it
  .skipIf(process.platform !== 'linux')
  .each([
    'ignored',
    'late exit',
    'late acknowledgement',
    'verified before pause',
    'delete running',
    'delete lost',
    'delete unverified',
    'start unchanged',
  ])('classifies Engine evidence for %s', async (scenario) => {
  const python = process.env.DOCKER_TEST_PYTHON;
  if (!python || process.env.GITHUB_ACTIONS !== 'true') throw Error('Hosted helper required');
  const root = await mkdtemp('/run/grace-'),
    socket = root + '/s';
  const info = await stat(root, { bigint: true });
  const id = 'a'.repeat(64),
    writes: string[] = [];
  let verifiedDelete = false;
  const server = createServer((client) => {
    client.on('error', () => {
      /* Expired calls close the socket. */
    });
    let data = '';
    client.on('data', (chunk: Buffer) => {
      data += chunk.toString();
      if (!data.includes('\r\n\r\n')) return;
      const [method = '', path = ''] = data.split(' ');
      data = '';
      const mutation = method !== 'GET';
      if (writes.length && method === 'GET' && path === '/v1.47/containers/cp.test.pod/json')
        verifiedDelete = true;
      if (mutation) writes.push(method + ' ' + path);
      const late = !!writes.length && !mutation && scenario === 'late exit';
      const exited = late || (writes.length > 0 && scenario === 'verified before pause');
      const stopped =
        scenario === 'start unchanged' ||
        scenario === 'delete lost' ||
        scenario === 'delete unverified';
      if (mutation && scenario === 'delete lost') {
        client.end();
        return;
      }
      if (mutation && scenario === 'start unchanged') {
        client.end('HTTP/1.1 304 Not Modified\r\n\r\n');
        return;
      }
      const item = {
        Id: id,
        Name: '/cp.test.pod',
        Config: {
          StopSignal: 'SIGUSR2',
          Labels: {
            'org.container-pods.state': String(info.dev) + ':' + String(info.ino),
            'org.container-pods.schema': '1',
            'org.container-pods.namespace': 'test',
            'org.container-pods.name': 'pod',
            'org.container-pods.generation': 'b'.repeat(32),
            'org.container-pods.metadata': '{}',
          },
        },
        ExecIDs: null,
        State: {
          Status: exited ? 'exited' : stopped ? 'created' : 'running',
          Running: !exited && !stopped,
          Paused: false,
          Restarting: false,
          Dead: false,
        },
      };
      const body = JSON.stringify(
        path === '/version'
          ? { Version: '29', MinAPIVersion: '1.44', ApiVersion: '1.47' }
          : path === '/v1.47/info'
            ? {
                ID: 'fixture',
                ServerVersion: '29',
                Architecture: 'x86_64',
                OSType: 'linux',
                OperatingSystem: 'Linux',
                CgroupVersion: '2',
                DefaultRuntime: 'runc',
                SecurityOptions: [],
              }
            : path.includes('?all=')
              ? [{ Id: id }]
              : item,
      );
      const send = () =>
        client.write(
          mutation
            ? 'HTTP/1.1 204 No Content\r\n\r\n'
            : 'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ' +
                String(Buffer.byteLength(body)) +
                '\r\n\r\n' +
                body,
        );
      if (late || (mutation && scenario === 'late acknowledgement')) {
        const timer = setTimeout(send, 2500);
        client.on('close', () => {
          clearTimeout(timer);
        });
      } else send();
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  try {
    const local = createLocalExec();
    let receipt: unknown;
    const driver = dockerLifecycle({
      python,
      socket,
      stateDirectory: root,
      timeoutMs: 8000,
      namespace: 'test',
      daemonId: 'fixture',
      dockerd: '/fixture/dockerd',
      authorize: () => ({ local: true, exclusive: true, quiescent: true }),
      command: 'image',
      stopSignal: 'USR2',
      timeoutSeconds: 1,
      canStart: () => true,
      // Substitute the peer check and optionally delay delivery after verification.
      exec: async (req) => {
        const result = await local({
          ...req,
          args: inject(req, scenario, (a) =>
            a
              .replace(
                '            verify_peer(client)',
                scenario === 'verified before pause' ? '            pass' : '            __hit__()',
              )
              .replace(
                'signal.setitimer(signal.ITIMER_REAL,0)',
                scenario === 'verified before pause'
                  ? '__hit__(); time.sleep(1.5); signal.setitimer(signal.ITIMER_REAL,0)'
                  : 'signal.setitimer(signal.ITIMER_REAL,0)',
              ),
          ),
        });
        receipt = JSON.parse(
          Buffer.from(result.stdoutBytes ?? [])
            .subarray(4)
            .toString(),
        );
        return result;
      },
    });
    if (scenario.startsWith('delete')) {
      const refused = scenario === 'delete running';
      await expect(driver.remove('pod')).rejects.toMatchObject({
        outcome: 'indeterminate',
      });
      if (!refused)
        expect(receipt).toMatchObject({
          result: { phase: scenario === 'delete lost' ? 'sent' : 'acknowledged' },
        });
      expect(verifiedDelete).toBe(scenario === 'delete unverified');
      expect(writes).toEqual(
        refused ? [] : ['DELETE /v1.47/containers/' + id + '?force=false&v=false'],
      );
      return;
    }
    if (scenario === 'start unchanged') {
      await expect(driver.start('pod')).rejects.toMatchObject({ outcome: 'failed' });
      expect(writes).toEqual(['POST /v1.47/containers/' + id + '/start']);
      return;
    }
    const start = performance.now();
    if (scenario === 'verified before pause') {
      await driver.stop('pod', { timeoutSeconds: 1 });
      expect(performance.now() - start).toBeGreaterThanOrEqual(1500);
      expect(writes).toEqual(['POST /v1.47/containers/' + id + '/kill?signal=SIGUSR2']);
      return;
    }
    await expect(driver.stop('pod', { timeoutSeconds: 1 })).rejects.toMatchObject({
      outcome: 'indeterminate',
      cause: { message: 'Docker operation timed out' },
    });
    expect(performance.now() - start).toBeLessThan(2400);
    expect(writes).toEqual(['POST /v1.47/containers/' + id + '/kill?signal=SIGUSR2']);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
