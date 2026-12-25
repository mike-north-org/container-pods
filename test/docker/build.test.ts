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
  DockerUnsupportedError,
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
          if (!change && !late) {
            const anchor = '        dispatched=True';
            return local({
              ...req,
              args: inject(req, 'offline BuildKit submission', (source) =>
                source.replace(
                  anchor,
                  `        __hit__(); require(path.startswith(b'/v1.47/build?version=2&networkmode=none&nocache=1&dockerfile='))
        with tarfile.open(fileobj=io.BytesIO(archive),mode='r:') as staged:
            require(b'dockerfile=.cp-layer-recipe&platform=linux%2Famd64' in path)
            recipe=staged.extractfile('.cp-layer-recipe').read()
            require(all(line==b'FROM scratch' for line in recipe.splitlines() if line.startswith(b'FROM ')))
            require(b'--from=sha256:' not in recipe)
${anchor}`,
                ),
              ),
            });
          }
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
      const inherited = execFileSync(
        'docker',
        [
          '--host',
          'unix://' + socket,
          'image',
          'inspect',
          '--format',
          '{{.Id}}',
          'local/parent-with-onbuild:test',
        ],
        { encoding: 'utf8' },
      ).trim();
      for (const recipe of [
        'FROM ' + inherited,
        'FROM sha256:' + '0'.repeat(64),
        'FROM scratch\nCOPY --from=missing:latest /x /x',
        'FROM scratch\nVOLUME /cache',
        'FROM scratch\nRUN --mount=type=cache,target=/x true',
        '#syntax=remote\nFROM scratch',
        'FROM scratch\nADD https://example.invalid/file /x',
      ]) {
        await writeFile(file, recipe);
        const attempt = driver.buildTemplate(plan, options);
        await expect(attempt).rejects.toBeInstanceOf(DockerUnsupportedError);
        await expect(attempt).rejects.toMatchObject({ outcome: 'not-applied' });
      }
      await writeFile(file, 'FROM scratch\nLABEL devcontainer.metadata=[]\n');
      await expect(driver.buildTemplate(plan, options)).rejects.toMatchObject({
        outcome: 'not-applied',
      });
      await writeFile(file, 'FROM scratch\nCOPY data /data\n');
      await writeFile(context + '/data', 'test');
      for (const create of [
        () => writeFile(context + '/.cp-layer-recipe', 'shadow'),
        () => symlink('../outside', context + '/bad'),
        () => link(context + '/data', context + '/bad'),
        () => writeFile(context + '/Recipe.dockerignore', 'data'),
      ]) {
        await create();
        await expect(driver.buildTemplate(plan, options)).rejects.toMatchObject({
          outcome: 'not-applied',
        });
        await rm(context + '/bad', { force: true });
        await rm(context + '/.cp-layer-recipe', { force: true });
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
        outcome: 'indeterminate',
        cause: expect.objectContaining({ message: 'Docker build failed' }) as unknown,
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
      await writeFile(
        file,
        'FROM ' + built.source.image + '\nCOPY --from=' + built.source.image + ' /data /again\n',
      );
      expect((await driver.buildTemplate(plan, options)).source.kind).toBe('image');
      // A static shell substitute checks the RUN sandbox without a distribution image.
      await writeFile(dir + '/private', 'outside');
      execFileSync('gcc', ['-static', '-o', context + '/probe', '-x', 'c', '-'], {
        input: `#include <unistd.h>
#include <stdio.h>
#include <string.h>
int main(void) {
  const char endpoint[] = {${Buffer.from(socket).join(',')},0};
  char line[256];
  FILE *receipt = fopen("/receipt","r");
  return access("/etc/resolv.conf",R_OK) || !access("${dir}/private",F_OK)
    || (access(endpoint,F_OK)==0)!=(access("/control",F_OK)==0) || !receipt || !fgets(line,sizeof line,receipt)
    || strcmp(line,"FROM scratch\\n");
}`,
      });
      await writeFile(file, 'FROM scratch\nCOPY probe /bin/sh\nCOPY Recipe /receipt\nRUN check\n');
      expect(
        (await driver.buildTemplate(plan, { ...options, maxBytes: 4194304 })).source.kind,
      ).toBe('image');
      // A regular file at the actual endpoint must flip the same probe.
      await writeFile(
        file,
        `FROM scratch\nCOPY probe /bin/sh\nCOPY Recipe /receipt\nCOPY data /control\nCOPY data ${socket}\nRUN check\n`,
      );
      expect(
        (await driver.buildTemplate(plan, { ...options, maxBytes: 4194304 })).source.kind,
      ).toBe('image');
      await rm(context + '/probe');
      await writeFile(file, 'FROM scratch\nCOPY missing /missing\n');
      await expect(driver.buildTemplate(plan, options)).rejects.toMatchObject({
        outcome: 'indeterminate',
        cause: expect.objectContaining({ message: 'Docker build failed' }) as unknown,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
