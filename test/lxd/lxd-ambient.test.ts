/** Exercise ambient selection against the client's current non-default project. */
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { createLocalExec, createLxdDriver } from '../../src/index.js';

it.skipIf(process.env.CONTAINER_PODS_TEST_AMBIENT !== '1')(
  'observes the current client project',
  async () => {
    const exec = createLocalExec();
    const project = `ctp-ambient-${randomBytes(4).toString('hex')}`;
    const name = `ctp-ambient-${randomBytes(4).toString('hex')}`;
    const run = async (...args: string[]) => {
      const result = await exec({ command: 'lxc', args });
      expect(result.exitCode, result.stderr).toBe(0);
      return result.stdout;
    };
    await run('init', process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04', name);
    try {
      await run(
        'project',
        'create',
        project,
        '-c',
        'features.profiles=false',
        '-c',
        'features.images=false',
      );
      try {
        await run('project', 'switch', project);
        try {
          const driver = createLxdDriver({
            connection: { kind: 'ambient-cli' },
            exec,
            canStart: () => true,
          });
          await driver.create(
            process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04',
            name,
          );
          expect(await driver.get(name)).toMatchObject({ name, status: 'stopped' });
          await driver.remove(name);
          expect(await driver.get(name)).toBeUndefined();
        } finally {
          await exec({ command: 'lxc', args: ['delete', '--force', name] });
        }
      } finally {
        await run('project', 'switch', 'default');
        await run('project', 'delete', project);
      }
    } finally {
      await run('delete', name);
    }
  },
);
