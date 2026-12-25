/** Differential checks use only an existing container ID and explicit configuration.
 * @see https://github.com/devcontainers/cli/blob/v0.93.0/src/spec-common/injectHeadless.ts
 */
import { it, expect } from 'vitest';
import { inject, frameOf } from '../support/docker-injection.js';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { createDockerDriver, createLocalExec, parseDockerTemplate } from 'container-pods';

it.skipIf(process.platform !== 'linux')(
  'matches the pinned CLI without workspace mounting or UID synchronization',
  { timeout: 220000 },
  async () => {
    const {
      DOCKER_TEST_SOCKET: socket,
      DOCKER_TEST_PYTHON: python,
      DOCKER_TEST_ID: daemonId,
      DOCKER_HOOK_IMAGE: image,
    } = process.env;
    if (process.env.GITHUB_ACTIONS !== 'true' || !socket || !image || !python || !daemonId)
      throw Error('Hosted Engine required');
    const local = createLocalExec();
    const driver = createDockerDriver({
      // A PTY can still look idle when stdin isn't attached. Require independent
      // evidence from the Engine registration in addition to the guest poll.
      exec: (request) => {
        const frame = frameOf(request) as { action: string; tty?: boolean };
        if (frame.action !== 'admission' || !frame.tty) return local(request);
        const anchor = "    require(registration['OpenStdin'] is body['AttachStdin'])";
        return local({
          ...request,
          args: inject(request, 'hook terminal input', (source) =>
            source.replace(
              anchor,
              "    __hit__(); require(registration['OpenStdin'] is True)\n" + anchor,
            ),
          ),
        });
      },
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
      // The CLI exposes this choice to embedders but hardcodes it in the binary.
      // Change only that switch in a private copy, leaving the reference merge intact.
      const bundle = await readFile(
        String(process.env.NODE_PATH?.split(':')[0]) +
          '/@devcontainers/cli/dist/spec-node/devContainersSpecCLI.js',
        'utf8',
      );
      const toggle = 'allowSystemConfigChange:!0';
      expect(bundle.split(toggle)).toHaveLength(2);
      const reference = dir + '/reference.cjs';
      await writeFile(reference, bundle.replace(toggle, 'allowSystemConfigChange:!1'));
      const file = dir + '/devcontainer.json';
      for (const [i, mode] of [
        'loginInteractiveShell',
        'loginShell',
        'interactiveShell',
        'none',
        'override',
        'interrupt',
        'failure',
      ].entries()) {
        const root = i === 0;
        const failure = mode === 'failure';
        const interrupt = mode === 'interrupt';
        // Each member must start before either can finish, in either scheduling order.
        const rendezvous = (own: string, other: string) =>
          'touch ' +
          own +
          '; i=0; while [ ! -f ' +
          other +
          ' ]; do i=$((i+1)); [ "$i" -lt 50 ] || exit 99; sleep 0.1; done; ';
        const config = {
          image,
          updateRemoteUserUID: false,
          containerUser: i === 1 ? 'dev' : 'root',
          ...(i === 1 ? {} : { remoteUser: root ? 'root' : 'dev' }),
          userEnvProbe: i < 4 ? mode : i === 4 ? 'loginShell' : 'none',
          containerEnv: {
            SHELL: '/usr/bin/bash',
            PATH: '/bin:/extra:/sbin:/usr/bin',
            PWD: '/configured',
          },
          remoteEnv: i === 4 ? { PATH: '/override:/bin:/usr/bin' } : {},
          onCreateCommand: ['/observe', 'literal $HOME'],
          updateContentCommand: 'echo update >> observation',
          postCreateCommand: failure
            ? {
                bad: rendezvous('bad', 'peer') + 'exit 7',
                peer: rendezvous('peer', 'bad') + 'sleep 1 && echo peer >> observation',
              }
            : 'pwd >> observation' + (interrupt ? '; exit 130' : ''),
          postStartCommand: ['/bin/sh', '-c', 'echo "$1" >> observation', 'sh', '$literal'],
          postAttachCommand: 'echo attached >> observation',
        };
        const parsed = parseDockerTemplate(JSON.stringify(config));
        if (!parsed.ok) throw Error('invalid fixture');
        await writeFile(file, JSON.stringify(config));
        const traces: string[] = [];
        for (const implementation of ['driver', 'cli']) {
          const name = implementation + String(i);
          const { instanceId } = await driver.createTemplate(parsed.value, name);
          const fence = { expectedInstanceId: instanceId };
          try {
            await driver.start(name, fence);
            if (implementation === 'driver') {
              await expect(
                driver.runTemplateHooks(parsed.value, name, 'a'.repeat(64)),
              ).rejects.toMatchObject({ outcome: 'not-applied' });
              const steps = await driver.runTemplateHooks(parsed.value, name, instanceId);
              if (failure)
                expect(steps.slice(2)).toEqual([
                  { hook: 'postCreateCommand', member: 'bad', exitCode: 7 },
                  { hook: 'postCreateCommand', member: 'peer', exitCode: 0 },
                ]);
              else expect(steps.map((x) => x.exitCode)).toEqual([0, 0, interrupt ? 130 : 0, 0, 0]);
            } else {
              const result = spawnSync(
                process.execPath,
                [reference, 'run-user-commands', '--container-id', instanceId, '--config', file],
                {
                  env: { ...process.env, DOCKER_HOST: 'unix://' + socket },
                  timeout: 25000,
                  encoding: 'utf8',
                },
              );
              expect(result.status, result.stderr).toBe(failure ? 1 : 0);
              if (failure)
                expect(result.stdout + result.stderr).toContain('bad of postCreateCommand');
            }
            const home = root ? '/root' : '/home/dev';
            const trace = (await driver.exec(name, ['/bin/cat', home + '/observation'], fence))
              .stdout;
            traces.push(trace);
            const [first, ...later] = trace.trimEnd().split('\n');
            const fields = first?.split('|') ?? [];
            const login = i < 2 || i === 4,
              interactive = i === 0 || i === 2;
            expect(fields.slice(0, 9)).toEqual([
              root ? '0:0' : '1000:1000',
              i === 4
                ? '/override:/bin:/usr/bin'
                : login
                  ? root
                    ? '/bin:/extra:/sbin:/shell:/usr/bin'
                    : '/bin:/extra:/shell:/usr/bin'
                  : config.containerEnv.PATH,
              login ? 'yes' : '-',
              interactive ? 'yes' : '-',
              login || interactive ? (root ? '0' : '1000') : '-',
              '/configured',
              'literal $HOME',
              '24x80',
              login || interactive ? '1' : '0',
            ]);
            if (!root) expect(fields[9]?.split(',')).toContain('1001');
            expect(later).toEqual(
              failure ? ['update', 'peer'] : ['update', home, '$literal', 'attached'],
            );
          } finally {
            await driver.forceRemove(name, fence);
          }
        }
        expect(traces[1]).toBe(traces[0]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
