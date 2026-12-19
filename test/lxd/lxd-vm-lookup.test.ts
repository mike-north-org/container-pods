/** Exact lookup of a stopped VM on a disposable VM-capable daemon. */
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { createLocalExec, createLxdDriver } from '../../src/index.js';

const image = process.env.CONTAINER_PODS_TEST_VM_IMAGE;

it.skipIf(!image)('distinguishes a stopped VM from absence', async () => {
  if (!image) throw new Error('VM image is required');
  const exec = createLocalExec();
  const name = `ctp-vm-${randomBytes(4).toString('hex')}`;
  const driver = createLxdDriver({ exec, project: 'default', canStart: () => true });
  try {
    const result = await exec({ command: 'lxc', args: ['init', '--vm', image, name] });
    expect(result.exitCode, result.stderr).toBe(0);
    await expect(driver.get(name)).rejects.toMatchObject({
      name: 'LxdWrongInstanceTypeError',
      actualType: 'virtual-machine',
    });
  } finally {
    await exec({ command: 'lxc', args: ['delete', '--force', name] });
  }
});
