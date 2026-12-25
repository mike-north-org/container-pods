/** @see https://docs.docker.com/reference/api/engine/version/v1.47/
 * @see https://github.com/moby/moby/blob/docker-v29.10.1/daemon/internal/builder-next/builder.go
 */
import { inject } from '../support/docker-injection.js';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import { mkdtemp, rm, writeFile, symlink, link, mkdir } from 'node:fs/promises';
import {
  createDockerDriver,
  parseDockerTemplate,
  createLocalExec,
  type DockerBuildOptions,
} from 'container-pods';

it.skipIf(process.platform !== 'linux')(
  'builds a local scratch image and publishes only its verified ID',
  { timeout: 120000 },
  async () => {
    const {
      DOCKER_TEST_SOCKET: socket,
      DOCKER_TEST_PYTHON: python,
      DOCKER_TEST_ID: daemonId,
    } = process.env;
    if (process.env.GITHUB_ACTIONS !== 'true' || !socket || !python || !daemonId)
      throw Error('Hosted Engine required');
    const local = createLocalExec();
    let submissions = 0;
    let late = false,
      change = false;
    const dir = await mkdtemp('/run/pod-private/build-');
    const driver = createDockerDriver({
      exec: (req) => {
        const frame = JSON.parse(
          Buffer.from(req.stdin ?? '')
            .subarray(4)
            .toString(),
        ) as { action: string };
        if (frame.action === 'build') {
          submissions++;
          if (change) writeFileSync(dir + '/tree/data', 'changed');
          if (late) {
            const anchor = '    ident=proof(body)';
            return local({
              ...req,
              args: inject(req, 'late build error', (source) =>
                source.replace(
                  anchor,
                  `    __hit__(); body+=b'{"errorDetail":{"message":"private"}}\\n'
${anchor}`,
                ),
              ),
            });
          }
        }
        return local(req);
      },
      socket,
      python,
      daemonId,
      namespace: 'builds',
      stateDirectory: '/run/pod-private/state',
      dockerd: '/opt/pod-engine/usr/bin/dockerd',
      timeoutMs: 30000,
      command: 'image',
      stopSignal: 'TERM',
      timeoutSeconds: 5,
      memorySwap: 'disabled',
      authorize: () => ({ local: true, exclusive: true, quiescent: true }),
      canStart: () => true,
    });
    try {
      const context = dir + '/tree';
      await mkdir(context);
      const file = context + '/Recipe';
      const parsed = parseDockerTemplate('{"build":{"dockerfile":"tree/Recipe"}}');
      if (!parsed.ok) throw Error('plan');
      const plan = parsed.value;
      const options: DockerBuildOptions = {
        configDirectory: dir,
        contextDirectory: context,
        maxBytes: 4096,
        maxMembers: 5,
        authorize: (approval) => {
          expect(approval.daemonId).toBe(daemonId);
          expect(approval.dockerfile).toBe('Recipe');
          expect(approval.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
          return {
            local: true,
            exclusive: true,
            quiescent: true,
            network: true,
            dependencies: true,
          };
        },
      };
      for (const source of [
        '# syntax=example.invalid/frontend\nFROM scratch',
        'FROM local/parent-with-onbuild:test',
      ]) {
        await writeFile(file, source);
        await expect(
          driver.buildTemplate(plan, { ...options, authorize: () => false }),
        ).rejects.toMatchObject({ outcome: 'not-applied' });
      }
      await writeFile(file, 'FROM scratch\nLABEL devcontainer.metadata=[]\n');
      await expect(driver.buildTemplate(plan, options)).rejects.toMatchObject({
        outcome: 'not-applied',
      });
      await writeFile(file, 'FROM scratch\nCOPY data /data\n');
      await writeFile(context + '/data', 'test');
      for (const create of [
        () => symlink('../outside', context + '/bad'),
        () => link(context + '/data', context + '/bad'),
        () => writeFile(context + '/Recipe.dockerignore', 'data'),
      ]) {
        await create();
        await expect(driver.buildTemplate(plan, options)).rejects.toMatchObject({
          outcome: 'not-applied',
        });
        await rm(context + '/bad', { force: true });
        await rm(context + '/Recipe.dockerignore', { force: true });
      }
      expect(submissions).toBe(0);
      for (const limits of [{ maxBytes: 1 }, { maxMembers: 1 }])
        await expect(driver.buildTemplate(plan, { ...options, ...limits })).rejects.toMatchObject({
          outcome: 'not-applied',
        });
      expect(submissions).toBe(0);
      change = true;
      await expect(driver.buildTemplate(plan, options)).rejects.toMatchObject({
        outcome: 'not-applied',
      });
      change = false;
      late = true;
      await expect(driver.buildTemplate(plan, options)).rejects.toMatchObject({
        outcome: 'failed',
      });
      late = false;
      const built = await driver.buildTemplate(plan, options);
      if (built.source.kind !== 'image') throw Error('expected image');
      expect(built.source.image).toMatch(/^sha256:[a-f0-9]{64}$/);
      const { instanceId } = await driver.createTemplate(built, 'built');
      try {
        const actual = execFileSync(
          'docker',
          ['--host', 'unix://' + socket, 'inspect', '--format', '{{.Image}}', instanceId],
          { encoding: 'utf8' },
        ).trim();
        expect(actual).toBe(built.source.image);
        expect((await driver.get('built'))?.instanceId).toBe(instanceId);
      } finally {
        await driver.remove('built', { expectedInstanceId: instanceId });
      }
      await writeFile(file, 'FROM scratch\nCOPY missing /missing\n');
      await expect(driver.buildTemplate(plan, options)).rejects.toMatchObject({
        outcome: 'failed',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
