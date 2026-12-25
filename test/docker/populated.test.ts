/**
 * Independent CLI fixtures on disposable hosted Engines only.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 * @see https://man7.org/linux/man-pages/man2/flock.2.html
 */
import { inject, frameOf } from '../support/docker-injection.js';
import { execFileSync } from 'node:child_process';
import {
  stat,
  chmod,
  copyFile,
  readFile,
  readdir,
  mkdtemp,
  rm,
  access,
  writeFile,
} from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { createLocalExec, type Exec } from '../../src/exec.js';
import {
  dockerScope,
  DockerUnsupportedError,
  DockerIndeterminateError,
} from '../../src/docker/scope.js';

/** Inject barriers only into the hosted test executor. */
function instrument(from: string, to: string, creationRead = false): Exec {
  const local = createLocalExec();
  return (request) =>
    (frameOf(request).action === 'creation') !== creationRead
      ? local(request)
      : local({ ...request, args: inject(request, from, (arg) => arg.replace(from, to)) });
}
async function wait(path: string) {
  for (let i = 0; i < 300; i++) {
    try {
      await access(path);
      return;
    } catch {
      await delay(10);
    }
  }
  throw Error('Barrier not reached');
}
it.skipIf(process.platform !== 'linux')(
  'checks canonical identity, root binding and publication boundaries',
  async () => {
    const {
      GITHUB_ACTIONS,
      DOCKER_TEST_SOCKET: socket,
      DOCKER_TEST_IMAGE: image,
      DOCKER_TEST_PYTHON: python,
      DOCKER_TEST_ID: daemonId,
    } = process.env;
    if (GITHUB_ACTIONS !== 'true' || !socket || !image || !python || !daemonId)
      throw Error('Hosted fixture required');
    const pinned = image;
    const cli = (...args: string[]) =>
      execFileSync('docker', ['--host', 'unix://' + socket, ...args], { encoding: 'utf8' }).trim();
    const namespace = 'N'.repeat(63),
      name = 'A'.repeat(63),
      stateDirectory = '/run/pod-private/state';
    const config = {
      socket,
      python,
      daemonId,
      namespace,
      stateDirectory,
      timeoutMs: 10000,
      exec: createLocalExec(),
      dockerd: '/opt/pod-engine/usr/bin/dockerd',
      authorize: () => ({ exclusive: true, local: true, quiescent: true }),
    };
    const owned = new Set<string>();
    const root = await stat(stateDirectory, { bigint: true });
    function create(ns: string, n: string, foreign = false, bound = true) {
      const labels = {
        namespace: ns,
        name: n,
        schema: '1',
        generation: 'a'.repeat(32),
        metadata: bound ? '{}' : JSON.stringify({ source: 'baseline' }),
        ...(bound ? { state: String(root.dev) + ':' + String(root.ino) } : {}),
      };
      const physical = 'cp.' + ns + '.' + n;
      const id = cli(
        'create',
        '--name',
        physical,
        ...(foreign
          ? []
          : Object.entries(labels).flatMap(([key, v]) => [
              '--label',
              'org.container-pods.' + key + '=' + v,
            ])),
        pinned,
      );
      owned.add(id);
      expect(cli('inspect', '--format', '{{.Id}}', physical)).toBe(id);
      return id;
    }
    const other = await mkdtemp('/run/alternate-');
    const scope = dockerScope(config);
    try {
      const id = create(namespace, name);
      const sibling = create(namespace, name.toLowerCase());
      const separate = create('Other', name);
      expect((await scope.list()).map((p) => p.instanceId).sort()).toEqual([id, sibling].sort());
      expect((await dockerScope({ ...config, namespace: 'Other' }).get(name))?.instanceId).toBe(
        separate,
      );
      const aliases = dockerScope({
        ...config,
        exec: instrument(
          'for row in summaries(filters):',
          "__hit__()\n        for row in [dict(r,Names=['/alias']) for r in summaries(filters)]:",
        ),
      });
      expect(await aliases.list()).toHaveLength(2);
      const unknown = dockerScope({
        ...config,
        exec: instrument("status = state['Status']", "__hit__(); status = 'future'"),
      });
      expect((await unknown.get(name))?.status).toBe('other');
      await expect(unknown.pendingOperations(name)).rejects.toThrow();
      await chmod('/run/pod-private', 0o777);
      try {
        await expect(scope.setMetadata(name, {})).rejects.toBeInstanceOf(DockerUnsupportedError);
      } finally {
        await chmod('/run/pod-private', 0o755);
      }
      const alternate = dockerScope({ ...config, stateDirectory: other });
      await expect(alternate.get(name)).rejects.toThrow();
      await expect(alternate.list()).rejects.toThrow();
      await expect(alternate.pendingOperations(name)).rejects.toThrow();
      const legacy = create(namespace, 'Legacy', false, false);
      // Reuse a proven override in the same daemon partition so a missing or
      // malformed file cannot accidentally satisfy the baseline-only assertion.
      const override = { source: 'disk', extra: 'disk-only' };
      await scope.setMetadata(name.toLowerCase(), override);
      expect((await scope.get(name.toLowerCase()))?.metadata).toEqual(override);
      const source = (await readdir(stateDirectory)).find((f) => f.endsWith(sibling + '.json'));
      if (!source) throw Error('Missing sibling override');
      const destination = stateDirectory + '/' + source.replace(sibling, legacy);
      await copyFile(stateDirectory + '/' + source, destination);
      try {
        expect((await scope.get('Legacy'))?.metadata).toEqual({ source: 'baseline' });
        expect((await scope.list()).find((row) => row.instanceId === legacy)?.metadata).toEqual({
          source: 'baseline',
        });
      } finally {
        await rm(destination);
      }
      await expect(scope.setMetadata('Legacy', {})).rejects.toBeInstanceOf(DockerUnsupportedError);
      create(namespace, 'Foreign', true);
      const before = await readdir(stateDirectory);
      for (const n of ['Foreign', 'Absent'])
        await expect(scope.setMetadata(n, {})).rejects.toThrow();
      expect(await readdir(stateDirectory)).toEqual(before);
      await expect(
        dockerScope({ ...config, stateDirectory: other }).setMetadata(name, {}),
      ).rejects.toBeInstanceOf(DockerUnsupportedError);
      expect(await readdir(other)).toEqual([]);
      const pause = (tag: string) =>
        "__hit__(); open('" +
        other +
        '/' +
        tag +
        "','w').close();\n        while not os.path.exists('" +
        other +
        "/go'): time.sleep(0.01)\n        ";
      const reader = dockerScope({
        ...config,
        exec: instrument(
          'require(not writing)\n        yield True',
          pause('reader') + 'require(not writing)\n        yield True',
        ),
      });
      const pending = reader.pendingOperations(name);
      await wait(other + '/reader');
      await scope.setMetadata(name, { initial: 'yes' });
      await writeFile(other + '/go', '');
      await expect(pending).rejects.toThrow();
      await rm(other + '/go');
      const first = dockerScope({
        ...config,
        exec: instrument('os.replace(temp', pause('first') + 'os.replace(temp'),
      }).setMetadata(name, { one: '1' });
      await wait(other + '/first');
      await expect(alternate.setMetadata(name, { split: 'no' })).rejects.toBeInstanceOf(
        DockerUnsupportedError,
      );
      const second = dockerScope({
        ...config,
        // The baseline read is the first lock acquisition of a metadata update.
        exec: instrument(
          'fcntl.flock(fd',
          "try:\n                fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)\n            except BlockingIOError:\n                __hit__(); open('" +
            other +
            "/second','w').close()\n            else:\n                require(writing)\n            fcntl.flock(fd",
          true,
        ),
      }).setMetadata(name, { two: '2' });
      await wait(other + '/second');
      expect(await scope.pendingOperations(name)).toEqual({ pending: true, skipped: 0 });
      expect((await scope.pendingOperations(name.toLowerCase())).pending).toBe(false);
      await writeFile(other + '/go', '');
      await Promise.all([first, second]);
      const file = (await readdir(stateDirectory)).find((f) => f.endsWith(id + '.json'));
      const stored = () =>
        readFile(stateDirectory + '/' + String(file), 'utf8').then(
          (data) => JSON.parse(data) as unknown,
        );
      expect(await stored()).toEqual({ initial: 'yes', one: '1', two: '2' });
      for (const point of ['os.replace(temp', 'temp = None']) {
        const broken = dockerScope({
          ...config,
          exec: instrument(point, '__hit__(); os.kill(os.getpid(),9); ' + point),
        });
        await expect(broken.setMetadata(name, { lost: 'yes' })).rejects.toBeInstanceOf(
          DockerIndeterminateError,
        );
        expect(await stored()).toEqual({
          initial: 'yes',
          one: '1',
          two: '2',
          ...(point === 'temp = None' ? { lost: 'yes' } : {}),
        });
      }
      expect(
        (await readdir(stateDirectory)).some((f) => f.includes(id) && f.endsWith('.tmp')),
      ).toBe(false);
      cli('rm', id);
      owned.delete(id);
      const replacement = create(namespace, name);
      expect(await scope.get(name)).toMatchObject({ instanceId: replacement, metadata: {} });
    } finally {
      await rm(other, { recursive: true, force: true });
      for (const id of owned) cli('rm', id);
    }
  },
);
