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
import { dockerScope, DockerUnsupportedError } from '../../src/docker/scope.js';
import { createLocalExec } from '../../src/exec.js';

it('refuses a socket relay before creating files', async () => {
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
    dockerd: '/opt/pod-engine/usr/bin/dockerd',
    authorize: () => ({ local: true, exclusive: true, quiescent: true }),
  };

  const server = createServer((client) => client.resume());
  await new Promise<void>((resolve) => server.listen(config.socket, resolve));
  try {
    await expect(dockerScope(config).setMetadata('A', {})).rejects.toBeInstanceOf(
      DockerUnsupportedError,
    );
    expect(await readdir(root)).toEqual(['s']);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
