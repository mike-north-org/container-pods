/** A lost lock-held worker response cannot prove that dependent writes did not run. */
import { expect, it } from 'vitest';
import type { Exec } from '../../src/exec.js';
import { validateBootstrapOptions } from '../../src/lxd/bootstrap-options.js';
import { dispatchBootstrapHost } from '../../src/lxd/bootstrap-dispatch.js';

it('preserves initialization conflict evidence from the host worker', async () => {
  const outcomes = [
    { step: 'snapd', status: 'already-satisfied', evidence: { kind: 'snapd', version: '2' } },
    {
      step: 'install',
      status: 'changed',
      evidence: { kind: 'snap', channel: '5.21/stable', revision: '10' },
    },
    {
      step: 'ready',
      status: 'already-satisfied',
      evidence: { kind: 'daemon', version: '5.21.11' },
    },
    {
      step: 'initialize',
      status: 'conflict',
      reason: 'existing-state',
      mayHaveChanged: false,
      evidence: {
        kind: 'pristine-mismatch',
        differences: [{ path: '/operations/success/0', observed: 'object', expected: 'missing' }],
      },
    },
    { step: 'membership', status: 'skipped', reason: 'not-requested' },
    { step: 'verify-access', status: 'skipped', reason: 'not-requested' },
  ];
  const exec: Exec = () =>
    Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({ outcomes }),
      stderr: '',
    });
  const options = validateBootstrapOptions({
    rootExec: exec,
    snapd: { kind: 'require-present' },
    channel: '5.21/stable',
    preseed: 'storage_pools: [{name: pool, driver: dir}]',
    exclusiveInitialization: true,
    readyTimeoutSeconds: 60,
  });
  expect(await dispatchBootstrapHost(options, ['-e', 'worker'])).toEqual(outcomes);
});

it('reports possible effects for each mutating stage after response loss', async () => {
  const exec: Exec = () => {
    throw new Error('lost');
  };
  const options = validateBootstrapOptions({
    rootExec: exec,
    snapd: { kind: 'require-present' },
    channel: '5.21/stable',
    preseed: 'storage_pools: [{name: pool, driver: dir}]',
    exclusiveInitialization: true,
    readyTimeoutSeconds: 60,
    membership: { account: 'worker', group: 'lxd' },
  });
  const outcomes = await dispatchBootstrapHost(options, ['-e', 'worker']);
  for (const step of ['snapd', 'install', 'initialize', 'membership'])
    expect(outcomes.find((item) => item.step === step)).toMatchObject({
      status: 'unverified',
      mayHaveChanged: true,
    });
  expect(outcomes.at(-1)).toMatchObject({ step: 'verify-access', status: 'skipped' });
});

it('does not dispatch when already aborted', async () => {
  let calls = 0;
  const exec: Exec = () => {
    calls++;
    throw new Error('unexpected');
  };
  const controller = new AbortController();
  controller.abort();
  const options = validateBootstrapOptions({
    rootExec: exec,
    snapd: { kind: 'require-present' },
    channel: '5.21/stable',
    preseed: 'storage_pools: [{name: pool, driver: dir}]',
    exclusiveInitialization: true,
    readyTimeoutSeconds: 60,
    signal: controller.signal,
  });
  const outcomes = await dispatchBootstrapHost(options, ['-e', 'worker']);
  expect(outcomes[0]).toMatchObject({ status: 'failed', reason: 'aborted', mayHaveChanged: false });
  expect(calls).toBe(0);
});

it('does not accept a successful report for a different channel', async () => {
  const report = {
    outcomes: [
      { step: 'snapd', status: 'already-satisfied', evidence: { kind: 'snapd', version: '2' } },
      {
        step: 'install',
        status: 'already-satisfied',
        evidence: { kind: 'snap', channel: 'latest/stable', revision: '10' },
      },
      {
        step: 'ready',
        status: 'already-satisfied',
        evidence: { kind: 'daemon', version: '5.21.0' },
      },
      {
        step: 'initialize',
        status: 'already-satisfied',
        evidence: { kind: 'initialization', verifiedResources: ['storage-pool:pool'] },
      },
      { step: 'membership', status: 'skipped', reason: 'not-requested' },
      { step: 'verify-access', status: 'skipped', reason: 'not-requested' },
    ],
  };
  const exec: Exec = () =>
    Promise.resolve({ exitCode: 0, signal: null, stdout: JSON.stringify(report), stderr: '' });
  const options = validateBootstrapOptions({
    rootExec: exec,
    snapd: { kind: 'require-present' },
    channel: '5.21/stable',
    preseed: 'storage_pools: [{name: pool, driver: dir}]',
    exclusiveInitialization: true,
    readyTimeoutSeconds: 60,
  });
  expect((await dispatchBootstrapHost(options, ['-e', 'worker']))[1]).toMatchObject({
    status: 'unverified',
    mayHaveChanged: true,
  });
});

it('does not accept a not-requested membership when membership was requested', async () => {
  const report = {
    outcomes: [
      { step: 'snapd', status: 'already-satisfied', evidence: { kind: 'snapd', version: '2' } },
      {
        step: 'install',
        status: 'already-satisfied',
        evidence: { kind: 'snap', channel: '5.21/stable', revision: '10' },
      },
      {
        step: 'ready',
        status: 'already-satisfied',
        evidence: { kind: 'daemon', version: '5.21.0' },
      },
      {
        step: 'initialize',
        status: 'already-satisfied',
        evidence: { kind: 'initialization', verifiedResources: ['storage-pool:pool'] },
      },
      { step: 'membership', status: 'skipped', reason: 'not-requested' },
      { step: 'verify-access', status: 'skipped', reason: 'not-requested' },
    ],
  };
  const exec: Exec = () =>
    Promise.resolve({ exitCode: 0, signal: null, stdout: JSON.stringify(report), stderr: '' });
  const options = validateBootstrapOptions({
    rootExec: exec,
    snapd: { kind: 'require-present' },
    channel: '5.21/stable',
    preseed: 'storage_pools: [{name: pool, driver: dir}]',
    exclusiveInitialization: true,
    readyTimeoutSeconds: 60,
    membership: { account: 'worker', group: 'lxd' },
  });
  expect((await dispatchBootstrapHost(options, ['-e', 'worker']))[4]).toMatchObject({
    status: 'unverified',
    mayHaveChanged: true,
  });
});

it('does not accept host claims of fresh-session access', async () => {
  const report = {
    outcomes: [
      { step: 'snapd', status: 'already-satisfied', evidence: { kind: 'snapd', version: '2' } },
      {
        step: 'install',
        status: 'already-satisfied',
        evidence: { kind: 'snap', channel: '5.21/stable', revision: '10' },
      },
      {
        step: 'ready',
        status: 'already-satisfied',
        evidence: { kind: 'daemon', version: '5.21.0' },
      },
      {
        step: 'initialize',
        status: 'already-satisfied',
        evidence: { kind: 'initialization', verifiedResources: ['storage-pool:pool'] },
      },
      {
        step: 'membership',
        status: 'already-satisfied',
        evidence: { kind: 'membership', account: 'worker', group: 'lxd' },
      },
      {
        step: 'verify-access',
        status: 'already-satisfied',
        evidence: { kind: 'access', account: 'worker', group: 'lxd' },
      },
    ],
  };
  const exec: Exec = () =>
    Promise.resolve({ exitCode: 0, signal: null, stdout: JSON.stringify(report), stderr: '' });
  const options = validateBootstrapOptions({
    rootExec: exec,
    snapd: { kind: 'require-present' },
    channel: '5.21/stable',
    preseed: 'storage_pools: [{name: pool, driver: dir}]',
    exclusiveInitialization: true,
    readyTimeoutSeconds: 60,
    membership: { account: 'worker', group: 'lxd' },
  });
  expect((await dispatchBootstrapHost(options, ['-e', 'worker']))[4]).toMatchObject({
    status: 'unverified',
    mayHaveChanged: true,
  });
});

it('does not accept a snapd installation when the caller required presence', async () => {
  const report = {
    outcomes: [
      { step: 'snapd', status: 'changed', evidence: { kind: 'snapd', version: '2' } },
      {
        step: 'install',
        status: 'already-satisfied',
        evidence: { kind: 'snap', channel: '5.21/stable', revision: '10' },
      },
      {
        step: 'ready',
        status: 'already-satisfied',
        evidence: { kind: 'daemon', version: '5.21.0' },
      },
      {
        step: 'initialize',
        status: 'already-satisfied',
        evidence: { kind: 'initialization', verifiedResources: ['storage-pool:pool'] },
      },
      { step: 'membership', status: 'skipped', reason: 'not-requested' },
      { step: 'verify-access', status: 'skipped', reason: 'not-requested' },
    ],
  };
  const exec: Exec = () =>
    Promise.resolve({ exitCode: 0, signal: null, stdout: JSON.stringify(report), stderr: '' });
  const options = validateBootstrapOptions({
    rootExec: exec,
    snapd: { kind: 'require-present' },
    channel: '5.21/stable',
    preseed: 'storage_pools: [{name: pool, driver: dir}]',
    exclusiveInitialization: true,
    readyTimeoutSeconds: 60,
  });
  expect((await dispatchBootstrapHost(options, ['-e', 'worker']))[0]).toMatchObject({
    status: 'unverified',
    mayHaveChanged: true,
  });
});
