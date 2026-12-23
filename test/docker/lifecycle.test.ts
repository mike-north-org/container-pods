/**
 * Real lifecycle contract on each disposable Engine image store.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 * @see https://man7.org/linux/man-pages/man7/signal.7.html
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { podDriverConformance } from '../../src/conformance.js';
import { createLocalExec } from '../../src/exec.js';
import { inspectDockerNode } from '../../src/docker/inspect.js';
import { dockerLifecycle } from '../../src/docker/lifecycle.js';
import { StartRefusedError, type PodDriver } from '../../src/pod-driver.js';

/** Fail if a shared case starts depending on an unavailable mechanism. */
function guarded(driver: ReturnType<typeof dockerLifecycle>): PodDriver {
  return new Proxy(driver, {
    get(target, key) {
      if (!Object.hasOwn(target, key)) throw Error(String(key));
      return Reflect.get(target, key) as unknown;
    },
  }) as PodDriver;
}
const cases = [1, 2, 3, 4, 5, 6, 11, 12, 16, 20, 23, 24, 29, 30];
it.skipIf(process.platform !== 'linux').each([...cases, 0])('lifecycle case %i', async (number) => {
  const socket = process.env.DOCKER_TEST_SOCKET,
    python = process.env.DOCKER_TEST_PYTHON,
    image = process.env.DOCKER_TEST_IMAGE;
  if (process.env.GITHUB_ACTIONS !== 'true' || !socket || !python || !image)
    throw Error('Missing hosted fixture');
  const stateDirectory = await mkdtemp(join(tmpdir(), 'scope-'));
  const connection = { socket, python, exec: createLocalExec(), stateDirectory, timeoutMs: 15000 };
  const observed = await inspectDockerNode(connection);
  if (!('engine' in observed) || observed.engine.status !== 'observed')
    throw Error('Missing Engine');
  const config = {
    ...connection,
    daemonId: observed.engine.id,
    namespace: 'case' + String(number),
    exclusive: true,
    command: ['/fixture', 'exit'],
    stopSignal: 'USR1' as const,
    timeoutSeconds: 5,
    canStart: () => true,
  };
  const driver = guarded(dockerLifecycle(config));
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
    if (number) {
      const test = podDriverConformance.find((c) => c.id === 'C' + String(number));
      if (!test) throw Error('Missing case');
      await test.run({ driver, fenced, image, name, timeoutSeconds: 5 });
    } else {
      const idle = dockerLifecycle({ ...config, command: 'image' });
      await idle.launch(image, name);
      await expect(idle.stop(name, { timeoutSeconds: 1 })).rejects.toThrow();
      expect((await idle.get(name))?.status).toBe('running');
      await idle.pause(name);
      await idle.start(name);
      await idle.forceStop(name);
      await idle.remove(name);
      await driver.launch(image, name);
      let calls = 0;
      const late = dockerLifecycle({
        ...config,
        canStartIdentity: (p) => Boolean(p.instanceId) && ++calls === 1,
      });
      await expect(late.restart(name)).rejects.toBeInstanceOf(StartRefusedError);
      expect((await driver.get(name))?.status).toBe('stopped');
    }
  } finally {
    for (const pod of await driver.list())
      if (pod.instanceId)
        await driver.forceRemove(pod.name, { expectedInstanceId: pod.instanceId });
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
