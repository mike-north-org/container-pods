/** Differential checks use only an existing container ID and explicit configuration.
 * @see https://github.com/devcontainers/cli/blob/v0.93.0/src/spec-common/injectHeadless.ts
 */
import { it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createDockerDriver, createLocalExec, parseDockerTemplate } from 'container-pods';

it.skipIf(process.platform !== 'linux')(
  'matches the pinned CLI without workspace mounting or UID synchronization',
  { timeout: 120000 },
  async () => {
    const {
      DOCKER_TEST_SOCKET: socket,
      DOCKER_TEST_PYTHON: python,
      DOCKER_TEST_ID: daemonId,
      DOCKER_HOOK_IMAGE: image,
    } = process.env;
    if (process.env.GITHUB_ACTIONS !== 'true' || !socket || !image || !python || !daemonId)
      throw Error('Hosted Engine required');
    const driver = createDockerDriver({
      exec: createLocalExec(),
      socket,
      python,
      daemonId,
      namespace: 'hooks',
      stateDirectory: '/run/pod-private/state',
      dockerd: '/opt/pod-engine/usr/bin/dockerd',
      timeoutMs: 15000,
      command: 'image',
      stopSignal: 'TERM',
      timeoutSeconds: 5,
      memorySwap: 'disabled',
      authorize: () => ({ local: true, exclusive: true, quiescent: true }),
      canStart: () => true,
    });
    const dir = await mkdtemp('/run/pod-private/hooks-');
    try {
      for (const [i, userEnvProbe] of [
        'loginInteractiveShell',
        'loginShell',
        'interactiveShell',
        'none',
      ].entries()) {
        const name = 'hook' + String(i);
        const config = {
          image,
          updateRemoteUserUID: false,
          remoteUser: i === 0 ? 'root' : 'dev',
          userEnvProbe,
          containerEnv: { PATH: '/extra:/sbin:/bin:/usr/bin', PWD: '/configured' },
          remoteEnv: i === 2 ? { PATH: '/override:/bin:/usr/bin' } : {},
          onCreateCommand: ['/observe', 'literal $HOME'],
          postCreateCommand:
            'test -t 1 && id -u >> observation && pwd >> observation && echo "$PATH" >> observation || exit 9',
          postStartCommand: ['/bin/sh', '-c', 'echo "$1" >> observation', 'sh', '$literal'],
        };
        const parsed = parseDockerTemplate(JSON.stringify(config));
        if (!parsed.ok) throw Error('invalid fixture');
        const { instanceId } = await driver.createTemplate(parsed.value, name);
        const fence = { expectedInstanceId: instanceId };
        try {
          await driver.start(name, fence);
          const results = await driver.runTemplateHooks(parsed.value, name, instanceId);
          expect(results.map((x) => x.exitCode)).toEqual([0, 0, 0]);
          const home = i === 0 ? '/root' : '/home/dev';
          const read = async () =>
            (await driver.exec(name, ['/bin/cat', home + '/observation'], fence)).stdout;
          const before = await read();
          const expectedPath =
            i === 2
              ? '/override:/bin:/usr/bin'
              : (i < 2 ? '/shell:' : '') + config.containerEnv.PATH;
          expect(before.split('\n')[0]).toBe(
            [
              i === 0 ? '0:0' : '1000:1000',
              expectedPath,
              i < 2 ? 'login' : '-',
              '/configured',
              'literal $HOME',
            ].join('|'),
          );
          expect(before).toContain(home + '\n');
          expect(before).toContain('$literal');
          const file = dir + '/devcontainer.json';
          await writeFile(file, JSON.stringify(config));
          execFileSync(
            'devcontainer',
            ['run-user-commands', '--container-id', instanceId, '--config', file],
            { env: { ...process.env, DOCKER_HOST: 'unix://' + socket }, timeout: 20000 },
          );
          expect(await read()).toBe(before + before);
          await expect(
            driver.runTemplateHooks(parsed.value, name, 'a'.repeat(64)),
          ).rejects.toMatchObject({ outcome: 'not-applied' });
          expect(await read()).toBe(before + before);
          const failure = parseDockerTemplate(
            JSON.stringify({
              image,
              remoteUser: config.remoteUser,
              userEnvProbe: 'none',
              postCreateCommand: { bad: 'exit 7', peer: 'exit 0' },
              postStartCommand: 'echo forbidden >> observation',
            }),
          );
          if (!failure.ok) throw Error('invalid failure fixture');
          expect(await driver.runTemplateHooks(failure.value, name, instanceId)).toEqual([
            { hook: 'postCreateCommand', member: 'bad', exitCode: 7 },
            { hook: 'postCreateCommand', member: 'peer', exitCode: 0 },
          ]);
          expect(await read()).toBe(before + before);
        } finally {
          await driver.forceRemove(name, fence);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
