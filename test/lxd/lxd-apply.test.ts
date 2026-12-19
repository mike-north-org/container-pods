/** Verify memory enforcement against the guest cgroup on a live LXD backend. */
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { createLxdDriver, LxdConflictError } from '../../src/lxd-driver.js';
import { parseApplyRequest } from '../../src/settings.js';

const exec = createLocalExec();
const privileged = process.env.CONTAINER_PODS_LXD_PRIVILEGED === '1';
const tls = process.env.CONTAINER_PODS_LXD_TLS === '1';
const driver = createLxdDriver({
  exec: (request) =>
    privileged && request.command === 'sh'
      ? exec({ ...request, command: 'sudo', args: ['-n', 'sh', ...(request.args ?? [])] })
      : exec(request),
  project: 'default',
  canStart: () => true,
});
const name = `ctp-apply-${randomBytes(4).toString('hex')}`;
const profile = `${name}-profile`;
const image = process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04';
let profileCreated = false;

/** Run project-scoped setup operations with aliases disabled. */
async function lxc(args: string[]): Promise<string> {
  const result = await exec({
    command: 'env',
    args: ['LXC_ALIASES=1', 'lxc', '--project', 'default', ...args],
  });
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result.stdout;
}

describe('LXD memory apply', () => {
  afterAll(async () => {
    if (await driver.get(name)) await driver.forceRemove(name);
    if (profileCreated) await lxc(['profile', 'delete', profile]);
  });
  it('observes set and clear while running and reports a stopped instance', async () => {
    await driver.launch(image, name);
    for (const [action, expected] of [
      [{ action: 'set', value: 268435456 }, '268435456'],
      [{ action: 'clear' }, 'max'],
    ] as const) {
      const request = parseApplyRequest({ memoryMax: action });
      if (!request.ok) throw new Error(request.error);
      expect((await driver.apply(name, request.value)).memoryMax?.status).toBe(
        action.action === 'set' ? 'enforced' : 'configured-only',
      );
      const observed = await driver.exec(name, ['cat', '/sys/fs/cgroup/memory.max']);
      expect(observed.exitCode).toBe(0);
      expect(observed.stdout.trim()).toBe(expected);
    }
    await driver.stop(name, { timeoutSeconds: 60 });
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply(name, request.value)).memoryMax?.status).toBe('configured-only');
    expect((await lxc(['config', 'get', name, 'limits.memory'])).trim()).toBe('268435456');
    await driver.start(name);
    const stateResponse = await exec({
      command: 'env',
      args: ['LXC_ALIASES=1', 'lxc', 'query', `/1.0/instances/${name}/state?project=default`],
    });
    expect(stateResponse.exitCode).toBe(0);
    const state = JSON.parse(stateResponse.stdout) as { memory: { total: number } };
    expect(state.memory.total).toBe(268435456);
    expect((await driver.apply(name, request.value)).memoryMax?.status).toBe('configured-only');
    await lxc(['profile', 'create', profile]);
    profileCreated = true;
    await lxc(['profile', 'set', profile, 'limits.memory=536870912']);
    await lxc(['profile', 'add', name, profile]);
    const clear = parseApplyRequest({ memoryMax: { action: 'clear' } });
    if (!clear.ok) throw new Error(clear.error);
    expect((await driver.apply(name, clear.value)).memoryMax?.status).toBe('unsupported');
  });
  it('preserves a concurrent config edit and reports a conflict', async () => {
    const concurrentName = `${name}-race`;
    let attempts = 0;
    const intercept = createLxdDriver({
      project: 'default',
      canStart: () => true,
      exec: async (request) => {
        if (request.command === 'curl' && request.args?.includes('PATCH')) {
          attempts++;
          await lxc(['config', 'set', concurrentName, 'limits.memory=536870912']);
        }
        return exec(request);
      },
    });
    try {
      await driver.create(image, concurrentName);
      const parsed = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
      if (!parsed.ok) throw new Error(parsed.error);
      expect((await intercept.apply(concurrentName, parsed.value)).memoryMax?.status).toBe(
        'conflict',
      );
      expect(attempts).toBe(1);
      expect((await lxc(['config', 'get', concurrentName, 'limits.memory'])).trim()).toBe(
        '536870912',
      );
    } finally {
      if (await driver.get(concurrentName)) await driver.forceRemove(concurrentName);
    }
  });
  it('refuses NIC pinning after an unrelated device edit', async () => {
    const concurrentName = `${name}-nic-race`;
    let attempts = 0;
    const intercept = createLxdDriver({
      project: 'default',
      canStart: () => true,
      exec: async (request) => {
        if (request.command === 'curl' && request.args?.includes('PATCH')) {
          attempts++;
          await lxc([
            'config',
            'device',
            'add',
            concurrentName,
            'race-disk',
            'disk',
            'source=/tmp',
            'path=/mnt/race',
          ]);
        }
        return exec(request);
      },
    });
    try {
      await driver.create(image, concurrentName);
      await expect(
        intercept.pinIPv4(concurrentName, { device: 'eth0', address: '192.0.2.10' }),
      ).rejects.toBeInstanceOf(LxdConflictError);
      expect(attempts).toBe(1);
      expect(await lxc(['config', 'device', 'list', concurrentName])).toContain('race-disk');
    } finally {
      if (await driver.get(concurrentName)) await driver.forceRemove(concurrentName);
    }
  });
});

describe.skipIf(!privileged && !tls)('LXD CPU weight apply', () => {
  const cpuName = `${name}-cpu`;
  afterAll(async () => {
    if (await driver.get(cpuName)) await driver.forceRemove(cpuName);
  });
  it.skipIf(tls)('enforces and retains the exact weight after restart', async () => {
    await driver.launch(image, cpuName);
    await lxc([
      'config',
      'set',
      cpuName,
      'raw.lxc=lxc.cgroup2.cpu.weight = 700\nlxc.cgroup2 =\nlxc.cgroup2.cpu.weight = 800',
    ]);
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply(cpuName, request.value)).cpuWeight?.status).toBe('enforced');
    const before = await driver.exec(cpuName, ['cat', '/sys/fs/cgroup/cpu.weight']);
    expect(before.exitCode).toBe(0);
    expect(before.stdout.trim()).toBe('500');
    await driver.restart(cpuName);
    const after = await driver.exec(cpuName, ['cat', '/sys/fs/cgroup/cpu.weight']);
    expect(after.exitCode).toBe(0);
    expect(after.stdout.trim()).toBe('500');
  });
  it.skipIf(!tls)(
    'persists the weight across restart over TLS without claiming live enforcement',
    async () => {
      await driver.launch(image, cpuName);
      const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
      if (!request.ok) throw new Error(request.error);
      expect((await driver.apply(cpuName, request.value)).cpuWeight?.status).toBe(
        'configured-only',
      );
      await driver.restart(cpuName);
      const after = await driver.exec(cpuName, ['cat', '/sys/fs/cgroup/cpu.weight']);
      expect(after.exitCode).toBe(0);
      expect(after.stdout.trim()).toBe('500');
    },
  );
});
