/**
 * Real lifecycle contract on each disposable Engine image store.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 * @see https://man7.org/linux/man-pages/man7/signal.7.html
 */
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm, readdir, stat, access, writeFile } from 'node:fs/promises';
import { DockerUnsupportedError } from '../../src/docker/scope.js';
import { it, expect } from 'vitest';
import { podDriverConformance } from '../../src/conformance.js';
import { createLocalExec } from '../../src/exec.js';
import { inspectDockerNode } from '../../src/docker/inspect.js';
import { dockerAdmission, dockerRun } from '../../src/docker/admission.js';
import { dockerLifecycle } from '../../src/docker/lifecycle.js';
import { PodReplacedError, StartRefusedError, type PodDriver } from '../../src/pod-driver.js';

/** A normal exit can accompany stream cutoff when descendants retain output. */
interface DockerExecResult {
  /** Guest status corroborated by the Engine event and terminal inspection. */
  readonly exitCode: number;
  /** The Engine status does not establish a guest signal. */
  readonly signal: null;
  /** UTF-8 decoding of only the stdout bytes delivered by the Engine. */
  readonly stdout: string;
  /** UTF-8 decoding of only the stderr bytes delivered by the Engine. */
  readonly stderr: string;
  /** Engine-delivered stdout, potentially truncated after the two-second stream wait. */
  readonly stdoutBytes: Uint8Array;
  /** Engine-delivered stderr, potentially truncated after the two-second stream wait. */
  readonly stderrBytes: Uint8Array;
}

/** Preserve implemented signatures and fail on access to unavailable mechanisms. */
function guarded<T extends ReturnType<typeof dockerLifecycle>>(
  driver: T,
): T & Omit<PodDriver, keyof T> {
  return new Proxy(driver, {
    get(target, key) {
      if (!Object.hasOwn(target, key)) throw Error(String(key));
      return Reflect.get(target, key) as unknown;
    },
  }) as T & Omit<PodDriver, keyof T>;
}
const cases = [1, 2, 3, 4, 5, 6, 8, 9, 10, 25, 11, 12, 16, 20, 23, 24, 29, 30];
it('accounts for every shared case exactly once', () => {
  const deferred = [13, 17, 18, 21, 22, 26, 27, 28];
  const fabricated = [7, 14, 15, 19];
  expect([...cases, ...deferred, ...fabricated].map((n) => 'C' + String(n)).sort()).toEqual(
    podDriverConformance.map((c) => c.id).sort(),
  );
  expect(
    podDriverConformance
      .filter((c) => c.fabricated)
      .map((c) => c.id)
      .sort(),
  ).toEqual(fabricated.map((n) => 'C' + String(n)).sort());
});
it.skipIf(process.platform !== 'linux').each([...cases, 0, -1, -2])(
  'lifecycle case %i',
  async (number) => {
    const socket = process.env.DOCKER_TEST_SOCKET,
      python = process.env.DOCKER_TEST_PYTHON,
      image = process.env.DOCKER_TEST_IMAGE;
    if (process.env.GITHUB_ACTIONS !== 'true' || !socket || !python || !image)
      throw Error('Missing hosted fixture');
    const stateDirectory = '/run/pod-private/state';
    const connection = {
      socket,
      python,
      exec: createLocalExec(),
      stateDirectory,
      timeoutMs: 15000,
    };
    const observed = await inspectDockerNode(connection);
    if (!('engine' in observed) || observed.engine.status !== 'observed')
      throw Error('Missing Engine');
    const config = {
      ...connection,
      daemonId: observed.engine.id,
      namespace: 'case' + String(number),
      dockerd: '/opt/pod-engine/usr/bin/dockerd',
      authorize: () => ({ local: true, exclusive: true, quiescent: true }),
      command: ['/fixture', 'exit'],
      stopSignal: 'USR1' as const,
      timeoutSeconds: 5,
      canStart: () => true,
    };
    /**
     * Docker returns only the bytes the Engine delivers. A background writer
     * keeping output open more than two seconds after exit can cause stream
     * cutoff and lost bytes even when the exit status is normal.
     */
    const guest = async (
      ...[pod, argv, settings]: Parameters<PodDriver['exec']>
    ): Promise<DockerExecResult> =>
      dockerAdmission(config)(pod, await dockerRun(config, pod), argv, settings);
    const driver = guarded(Object.assign(dockerLifecycle(config), { exec: guest }));
    let count = 0;
    const fenced = {
      driver: guarded(
        dockerLifecycle({
          ...config,
          canStart: () => false,
          exec: (req) => {
            count++;
            return connection.exec(req);
          },
        }),
      ),
      commandCount: () => count,
    };
    const name = 'workspace';
    try {
      const cli = (...args: string[]) =>
        execFileSync('docker', ['--host', 'unix://' + socket, ...args], {
          encoding: 'utf8',
        }).trim();
      const physical = 'cp.' + config.namespace + '.' + name;
      const root = await stat(stateDirectory, { bigint: true });
      const binding = String(root.dev) + ':' + String(root.ino);
      const inspect = () =>
        cli(
          'inspect',
          '--format',
          '{{.Id}} {{index .Config.Labels "org.container-pods.state"}} {{.State.Status}} {{.State.ExitCode}}',
          physical,
        );
      if (number === -1) {
        // Pause inside the first creator's critical section. Engine name
        // uniqueness alone cannot make the second helper observe contention.
        const dir = await mkdtemp('/run/creators-');
        const waitFor = async (path: string) => {
          for (let i = 0; i < 400; i++) {
            try {
              await access(dir + path);
              return;
            } catch {
              await delay(10);
            }
          }
          throw Error('Creator barrier not reached');
        };
        const creator = (anchor: string, insert: string) =>
          dockerLifecycle({
            ...config,
            exec: (req) =>
              connection.exec({
                ...req,
                args: req.args?.map((a) => a.replace(anchor, insert + anchor)) ?? [],
              }),
          });
        const holder = creator(
          'result = transition()',
          "open('" +
            dir +
            "/held','w').close()\n            while not os.path.exists('" +
            dir +
            "/go'): time.sleep(0.01)\n            ",
        );
        const contender = creator(
          'fcntl.flock(fd',
          "try:\n                fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)\n            except BlockingIOError:\n                open('" +
            dir +
            "/blocked','w').close()\n            else:\n                raise ValueError()\n            ",
        );
        const attempts = [holder.create(image, name)];
        try {
          await waitFor('/held');
          attempts.push(contender.create(image, name));
          await waitFor('/blocked');
        } finally {
          await writeFile(dir + '/go', '');
          const results = await Promise.allSettled(attempts);
          await rm(dir, { recursive: true, force: true });
          expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
        }
        const first = (await driver.get(name))?.instanceId;
        if (!first) throw Error('Missing winner');
        expect(inspect()).toBe([first, binding, 'created', 0].join(' '));
        await driver.remove(name);
        await expect(
          driver.forceRemove(name, { expectedInstanceId: first }),
        ).rejects.toBeInstanceOf(PodReplacedError);
        await driver.create(image, name);
        const paused = dockerLifecycle({
          ...config,
          canStartIdentity: async () => {
            await driver.remove(name);
            await driver.launch(image, name);
            return true;
          },
        });
        await expect(paused.start(name)).rejects.toBeInstanceOf(PodReplacedError);
        const replacement = (await driver.get(name))?.instanceId;
        await expect(
          driver.forceRemove(name, { expectedInstanceId: first }),
        ).rejects.toBeInstanceOf(PodReplacedError);
        expect(inspect()).toBe([replacement, binding, 'running', 0].join(' '));
      } else if (number === -2) {
        for (const legacy of [true, false]) {
          const labels = legacy
            ? Object.entries({
                name,
                namespace: config.namespace,
                schema: '1',
                generation: 'a'.repeat(32),
                metadata: '{}',
              }).flatMap(([key, value]) => ['--label', 'org.container-pods.' + key + '=' + value])
            : [];
          const foreign = cli('create', '--name', physical, ...labels, image);
          try {
            for (const call of [
              () => driver.create(image, name),
              () => driver.start(name),
              () => driver.remove(name),
              () => driver.forceRemove(name),
            ]) {
              await expect(call()).rejects.toMatchObject({ outcome: 'not-applied' });
              expect(cli('inspect', '--format', '{{.Id}} {{.State.Status}}', physical)).toBe(
                foreign + ' created',
              );
            }
          } finally {
            cli('rm', foreign);
          }
        }
      } else if (number) {
        const test = podDriverConformance.find((c) => c.id === 'C' + String(number));
        if (!test) throw Error('Missing case');
        await test.run({ driver, fenced, image, name, timeoutSeconds: 5 });
      } else {
        await driver.create(image, name);
        await driver.setMetadata(name, { binding: 'original' });
        const alternate = await mkdtemp('/run/other-root-');
        try {
          const other = dockerLifecycle({ ...config, stateDirectory: alternate });
          await expect(other.setMetadata(name, { binding: 'changed' })).rejects.toBeInstanceOf(
            DockerUnsupportedError,
          );
          await expect(other.forceRemove(name)).rejects.toMatchObject({ outcome: 'not-applied' });
          await expect(other.start(name)).rejects.toThrow();
          expect(await readdir(alternate)).toEqual([]);
          expect(await driver.get(name)).toMatchObject({
            status: 'stopped',
            metadata: { binding: 'original' },
          });
        } finally {
          await rm(alternate, { recursive: true, force: true });
        }
        // Lifecycle identity and state must remain usable without metadata reads.
        const unreadable: typeof connection.exec = (req) =>
          connection.exec({
            ...req,
            args:
              req.args?.map((arg) =>
                arg.replace('def overrides(path):', 'def overrides(path):\n    raise ValueError()'),
              ) ?? [],
          });
        const withoutMetadata = dockerLifecycle({ ...config, exec: unreadable });
        await expect(withoutMetadata.get(name)).rejects.toThrow();
        await withoutMetadata.start(name);
        await withoutMetadata.pause(name);
        await withoutMetadata.resume(name);
        await dockerLifecycle({
          ...config,
          canStartIdentity: () => true,
          exec: unreadable,
        }).restart(name);
        await driver.stop(name, { timeoutSeconds: 5 });
        await driver.remove(name);
        const idle = dockerLifecycle({ ...config, command: 'image' });
        await idle.launch(image, name);
        await expect(idle.stop(name, { timeoutSeconds: 1 })).rejects.toMatchObject({
          outcome: 'indeterminate',
          reason: 'timeout',
        });
        expect((await idle.get(name))?.status).toBe('running');
        await idle.pause(name);
        await idle.start(name);
        await idle.forceStop(name);
        await idle.remove(name);
        await driver.launch(image, name);
        const original = (await driver.get(name))?.instanceId;
        await driver.stop(name, { timeoutSeconds: 5 });
        expect(inspect()).toBe([original, binding, 'exited', 0].join(' '));
        await driver.start(name);
        await driver.restart(name);
        expect(inspect()).toBe([original, binding, 'running', 0].join(' '));
        let calls = 0;
        const late = dockerLifecycle({
          ...config,
          canStartIdentity: (p) => Boolean(p.instanceId) && ++calls === 1,
        });
        await expect(late.restart(name)).rejects.toMatchObject({
          outcome: 'indeterminate',
          cause: expect.any(StartRefusedError) as unknown,
        });
        expect((await driver.get(name))?.status).toBe('stopped');
      }
    } finally {
      for (const pod of await driver.list())
        if (pod.instanceId)
          await driver.forceRemove(pod.name, { expectedInstanceId: pod.instanceId });
    }
  },
);
