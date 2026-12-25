/**
 * Scripted stats with real Linux process lifetimes and stale Engine state.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 * @see https://man7.org/linux/man-pages/man2/pidfd_open.2.html
 * @see https://github.com/moby/moby/blob/docker-v29.10.1/daemon/stats.go
 */
import { inject } from '../support/docker-injection.js';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { it, expect } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { DockerTransportError } from '../../src/docker/transport.js';
import { dockerObservations } from '../../src/docker/observations.js';

it
  .skipIf(process.platform !== 'linux')
  .each(['overlap', 'running', 'exit', 'empty', 'contradiction'])(
  'checks one full-ID stats request with %s evidence',
  async (scenario) => {
    const python = process.env.DOCKER_TEST_PYTHON;
    if (!python || process.env.GITHUB_ACTIONS !== 'true') throw Error('Hosted helper required');
    const root = await mkdtemp('/run/stats-'),
      socket = root + '/s',
      id = 'a'.repeat(64),
      name = '/cp.test.pod';
    const init = spawn('/bin/sleep', ['30']);
    const calls: string[] = [];
    const server = createServer((client) => {
      let data = '';
      client.on('data', (chunk: Buffer) => {
        data += chunk.toString();
        if (!data.includes('\r\n\r\n')) return;
        const [method, path = ''] = data.split(' ');
        data = '';
        const stats = path.includes('/stats');
        if (stats) calls.push(String(method) + ' ' + path);
        const empty = scenario === 'empty' || scenario === 'contradiction';
        const value =
          path === '/version'
            ? { Version: '29', MinAPIVersion: '1.44', ApiVersion: '1.47' }
            : path === '/v1.47/info'
              ? { ID: 'fixture', ServerVersion: '29', Architecture: 'x86_64', OSType: 'linux' }
              : path.includes('?all=')
                ? [{ Id: id }]
                : stats
                  ? {
                      id,
                      name,
                      os_type: 'linux',
                      read: empty ? '0001-01-01T00:00:00Z' : '2026-01-02T00:00:00Z',
                      cpu_stats: { cpu_usage: { total_usage: empty ? 0 : 1000 } },
                      memory_stats: scenario === 'empty' ? {} : { usage: 4096 },
                    }
                  : {
                      Id: id,
                      Name: name,
                      Config: {
                        Labels: {
                          'org.container-pods.name': 'pod',
                          'org.container-pods.namespace': 'test',
                          'org.container-pods.schema': '1',
                          'org.container-pods.generation': 'a'.repeat(32),
                        },
                      },
                      State: {
                        Pid: init.pid,
                        StartedAt: '2026-01-01T00:00:00Z',
                        Status: 'running',
                        Running: true,
                        Paused: false,
                        Restarting: false,
                        Dead: false,
                      },
                    };
        const body = JSON.stringify(value);
        const send = () =>
          client.write(
            'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ' +
              String(Buffer.byteLength(body)) +
              '\r\n\r\n' +
              body,
          );
        if (stats && scenario === 'exit') {
          init.once('exit', send);
          init.kill();
        } else send();
      });
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    try {
      const local = createLocalExec();
      // Only the daemon and container membership are synthetic. Keep pidfd
      // polling intact even when both inspections claim the process is live.
      const d = dockerObservations({
        python,
        socket,
        timeoutMs: 5000,
        namespace: 'test',
        daemonId: 'fixture',
        stateDirectory: root,
        dockerd: '/fixture/dockerd',
        exec: (req) =>
          local({
            ...req,
            args: inject(req, scenario, (a) =>
              a
                .replace(
                  '        require(not writing)\n        yield True',
                  scenario === 'overlap'
                    ? '        require(not writing)\n        __hit__(); os.close(os.open(path,os.O_CREAT|os.O_WRONLY,0o600,dir_fd=directory))\n        yield True'
                    : '        require(not writing)\n        yield True',
                )
                .replace(
                  '            verify_peer(client)',
                  scenario === 'overlap' ? '            pass' : '            __hit__()',
                )
                .replace('def member(pid,ident):', 'def member(pid,ident):\n    return True'),
            ),
          }),
      });
      if (scenario === 'overlap') {
        await expect(
          d.samples('pod', { expectedInstanceId: 'b'.repeat(64) }),
        ).rejects.toBeInstanceOf(DockerTransportError);
        expect(calls).toEqual([]);
        return;
      }
      const result = d.samples('pod', { expectedInstanceId: id });
      if (scenario === 'contradiction') await expect(result).rejects.toThrow();
      else
        expect(await result).toEqual(
          scenario === 'running' ? { memoryBytes: 4096, cpuNanoseconds: 1000n } : {},
        );
      expect(calls).toEqual(['GET /v1.47/containers/' + id + '/stats?stream=false&one-shot=true']);
    } finally {
      init.kill();
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
