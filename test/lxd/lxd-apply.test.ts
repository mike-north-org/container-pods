/** Verify memory enforcement against the guest cgroup on a live LXD backend. */
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { parseApplyRequest } from '../../src/settings.js';

const driver = createLxdDriver({
  exec: createLocalExec(),
  project: 'default',
  canStart: () => true,
});
const name = `ctp-apply-${randomBytes(4).toString('hex')}`;
const image = process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04';

describe('LXD memory apply', () => {
  afterAll(async () => {
    if (await driver.get(name)) await driver.forceRemove(name);
  });
  it('observes set and clear while running and reports a stopped instance', async () => {
    await driver.launch(image, name);
    for (const [action, expected] of [
      [{ action: 'set', value: 268435456 }, '268435456'],
      [{ action: 'clear' }, 'max'],
    ] as const) {
      const request = parseApplyRequest({ memoryMax: action });
      if (!request.ok) throw new Error(request.error);
      expect((await driver.apply(name, request.value)).memoryMax?.status).toBe('enforced');
      const observed = await driver.exec(name, ['cat', '/sys/fs/cgroup/memory.max']);
      expect(observed.exitCode).toBe(0);
      expect(observed.stdout.trim()).toBe(expected);
    }
    await driver.stop(name, { timeoutSeconds: 60 });
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply(name, request.value)).memoryMax?.status).toBe('configured-only');
  });
});
