/** A template's bind mount and hook must work on an actual LXD instance. */
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  createLocalExec,
  createLxdDriver,
  launchTemplate,
  parseTemplate,
} from '../../src/index.js';

it('launches a template with a read-only bind and a hook', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ctp-template-'));
  const name = `ctp-template-${randomBytes(8).toString('hex')}`;
  const driver = createLxdDriver({
    exec: createLocalExec(),
    project: 'default',
    canStart: () => true,
  });
  try {
    await writeFile(join(directory, 'marker'), 'example');
    await chmod(directory, 0o755);
    const template = parseTemplate(
      JSON.stringify({
        image: process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04',
        mounts: [{ type: 'bind', source: directory, target: '/mnt/example', readonly: true }],
        containerEnv: { TEMPLATE_VALUE: '-' },
        onCreateCommand: ['cat', '/mnt/example/marker'],
      }),
    );
    if (!template.ok) throw new Error(template.error);
    const result = await launchTemplate(driver, template.value, name);
    expect(result.steps.map((step) => step.kind)).toEqual([
      'create',
      'mount',
      'environment',
      'start',
      'hook',
    ]);
    expect(result.steps.at(-1)).toMatchObject({ kind: 'hook', exitCode: 0, stdout: 'example' });
    const write = await driver.exec(name, ['/bin/sh', '-c', 'echo denied > /mnt/example/marker']);
    expect(write.exitCode).not.toBe(0);
    const mount = await driver.exec(name, [
      '/bin/sh',
      '-c',
      'awk \'$5 == "/mnt/example" {print $6}\' /proc/self/mountinfo',
    ]);
    expect(mount.exitCode).toBe(0);
    expect(mount.stdout.trim().split(',')).toContain('ro');
    const env = await driver.exec(name, ['/bin/sh', '-c', 'printf %s "$TEMPLATE_VALUE"']);
    expect(env.exitCode).toBe(0);
    expect(env.stdout).toBe('-');
  } finally {
    try {
      if (await driver.get(name)) await driver.forceRemove(name);
      expect(await driver.get(name)).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 180000);
