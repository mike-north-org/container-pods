/** Mutation failures distinguish dispatch refusal, completed failure and lost replies. */
import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { createBareLinuxDriver } from '../../src/bare-driver.js';
import { MutationError } from '../../src/mutation-error.js';
import { parseApplyRequest } from '../../src/settings.js';
import { applyCpuWeight } from '../../src/lxd/cpu-weight.js';

it('classifies validation before an LXD create as not applied', async () => {
  let calls = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => {
      calls++;
      return Promise.reject(new Error('unexpected'));
    },
  });
  await expect(driver.create('', 'pod')).rejects.toMatchObject({ outcome: 'not-applied' });
  expect(calls).toBe(0);
});

it('classifies invalid LXD apply input before dispatch', async () => {
  let calls = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => {
      calls++;
      return Promise.reject(new Error('unexpected'));
    },
  });
  const parsed = parseApplyRequest({ nice: { action: 'clear' } });
  if (!parsed.ok) throw new Error(parsed.error);
  await expect(driver.apply('../invalid', parsed.value)).rejects.toMatchObject({
    outcome: 'not-applied',
  });
  expect(calls).toBe(0);
});

it('classifies a CPU settings observation failure before any write', async () => {
  const cause = new Error('inventory unavailable');
  let writes = 0;
  await expect(
    applyCpuWeight(
      () => Promise.reject(new Error('unexpected')),
      'default',
      'pod',
      { action: 'set', value: 500 },
      () => Promise.reject(cause),
      () => {
        writes++;
        return Promise.resolve('written');
      },
      () => Promise.resolve(undefined),
      () => Promise.resolve(undefined),
    ),
  ).rejects.toMatchObject({ outcome: 'not-applied', cause });
  expect(writes).toBe(0);
});

it('classifies a previously classified CPU observation failure by this call', async () => {
  const prior = new MutationError('indeterminate', 'observation failed');
  await expect(
    applyCpuWeight(
      () => Promise.reject(new Error('unexpected')),
      'default',
      'pod',
      { action: 'set', value: 500 },
      () => Promise.reject(prior),
      () => Promise.resolve('written'),
      () => Promise.resolve(undefined),
      () => Promise.resolve(undefined),
    ),
  ).rejects.toMatchObject({ outcome: 'not-applied', cause: prior });
});

it('classifies a completed LXD create failure and preserves provider diagnostics', async () => {
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () =>
      Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: 'provider refused' }),
  });
  await expect(driver.create('image', 'pod')).rejects.toMatchObject({
    outcome: 'failed',
    message: expect.stringContaining('provider refused') as string,
  });
});

it('classifies an executor rejection during LXD create as indeterminate', async () => {
  const cause = new Error('connection lost');
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => Promise.reject(cause),
  });
  await expect(driver.create('image', 'pod')).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause,
    message: expect.stringContaining('connection lost') as string,
  });
});

it('classifies a refused launch before dispatch', async () => {
  let calls = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => false,
    exec: () => {
      calls++;
      return Promise.reject(new Error('unexpected'));
    },
  });
  await expect(driver.launch('image', 'pod')).rejects.toMatchObject({ outcome: 'not-applied' });
  expect(calls).toBe(0);
});

it('does not inherit the classification of a fence failure from another operation', async () => {
  const prior = new MutationError('indeterminate', 'earlier operation');
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => {
      throw prior;
    },
    exec: () => Promise.reject(new Error('unexpected')),
  });
  await expect(driver.launch('image', 'pod')).rejects.toMatchObject({
    outcome: 'not-applied',
    cause: prior,
  });
});

it('does not inherit a prior classification from a read before an LXD start', async () => {
  const prior = new MutationError('failed', 'inventory failure');
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => Promise.reject(prior),
  });
  await expect(driver.start('pod')).rejects.toMatchObject({ outcome: 'not-applied' });
});

it.each([
  { outcome: 'failed', result: { exitCode: 1, signal: null, stdout: '', stderr: 'refused' } },
  { outcome: 'indeterminate', result: undefined },
] as const)('classifies an LXD stop request as $outcome', async ({ outcome, result }) => {
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => (result ? Promise.resolve(result) : Promise.reject(new Error('lost reply'))),
  });
  await expect(driver.forceStop('pod')).rejects.toMatchObject({ outcome });
});

it('reports a lost bare setting reply as indeterminate', async () => {
  const request = parseApplyRequest({ nice: { action: 'set', value: 5 } });
  if (!request.ok) throw new Error(request.error);
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => true,
    exec: () => Promise.reject(new Error('lost setting reply')),
  });
  await expect(driver.apply('pod', request.value)).rejects.toMatchObject({
    outcome: 'indeterminate',
    message: expect.stringContaining('lost setting reply') as string,
  });
});

it('classifies a bare start fence refusal before dispatch', async () => {
  let calls = 0;
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => false,
    exec: () => {
      calls++;
      return Promise.reject(new Error('unexpected'));
    },
  });
  await expect(driver.start('pod')).rejects.toMatchObject({ outcome: 'not-applied' });
  expect(calls).toBe(0);
});

it.each([
  { outcome: 'failed', result: { exitCode: 1, signal: null, stdout: '', stderr: 'refused' } },
  { outcome: 'indeterminate', result: undefined },
] as const)('classifies a bare stop request as $outcome', async ({ outcome, result }) => {
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => true,
    exec: () => (result ? Promise.resolve(result) : Promise.reject(new Error('lost reply'))),
  });
  await expect(driver.forceStop('pod')).rejects.toMatchObject({ outcome });
});
