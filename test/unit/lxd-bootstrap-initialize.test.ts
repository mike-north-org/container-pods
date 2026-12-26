/** Initialization may write only after a fresh pristine observation. */
import { expect, it } from 'vitest';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { pristine521, pristine610 } from '../../src/lxd/bootstrap-fixtures.js';
import { parseBootstrapPreseed } from '../../src/lxd/bootstrap-preseed.js';
import { BootstrapDeadlineBeforeDispatch } from '../../src/lxd/bootstrap-deadline.js';
import { ensureBootstrapInitialized } from '../../src/lxd/bootstrap-initialize.js';

const wanted = parseBootstrapPreseed('storage_pools: [{name: pool, driver: dir}]');
const baseline = {
  version: '5.21.0',
  clustered: false,
  config: {},
  projects: [{ name: 'default', config: {} }],
  profiles: [{ name: 'default', config: {}, devices: {} }],
  storagePools: [],
  networks: [],
  networkAcls: [],
  networkZones: [],
  instances: [],
  images: [],
  imageAliases: [],
  certificates: [],
  authGroups: [
    {
      name: 'admins',
      description: 'Server administrators',
      permissions: [{ entity_type: 'server', entitlement: 'admin', url: '/1.0' }],
      identities: {},
      identity_provider_groups: null,
    },
  ],
  identities: [],
  identityProviderGroups: [],
  operations: {},
};
const empty = { config: {}, projects: [], profiles: [], networks: [], storagePools: [] };
const matching = {
  ...empty,
  storagePools: [{ name: 'pool', driver: 'dir', config: {}, status: 'Created' }],
};
const identity = { fingerprint: 'fixture', pid: 42 };

it('does not claim a preseed refused before dispatch', async () => {
  const exec: Exec = () => {
    throw new BootstrapDeadlineBeforeDispatch();
  };
  const read = () => Promise.resolve({ requested: empty, pristine: baseline, identity });
  expect(await ensureBootstrapInitialized(exec, wanted, baseline, read)).toMatchObject({
    status: 'failed',
    mayHaveChanged: false,
  });
});

it('retains uncertainty when read-back is refused after preseed', async () => {
  const exec: Exec = () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  let reads = 0;
  const read = () => {
    if (++reads > 1) throw new BootstrapDeadlineBeforeDispatch();
    return Promise.resolve({ requested: empty, pristine: baseline, identity });
  };
  expect(await ensureBootstrapInitialized(exec, wanted, baseline, read)).toMatchObject({
    status: 'unverified',
    mayHaveChanged: true,
  });
});

it('does not preseed a network whose name belongs to an unmanaged interface', async () => {
  const requested = parseBootstrapPreseed(
    'storage_pools: [{name: pool, driver: dir}]\nnetworks: [{name: nic0, type: bridge}]',
  );
  const exec: Exec = () => {
    throw new Error('unexpected write');
  };
  const read = () =>
    Promise.resolve({
      requested: {
        ...empty,
        networks: [{ name: 'nic0', managed: false, type: 'physical', status: '', config: {} }],
      },
      pristine: baseline,
      identity,
    });
  expect(await ensureBootstrapInitialized(exec, requested, baseline, read)).toMatchObject({
    status: 'conflict',
    reason: 'existing-state',
    mayHaveChanged: false,
  });
});

it('reports a changed daemon during read-back as unverified', async () => {
  const exec: Exec = () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  let reads = 0;
  const read = () =>
    Promise.resolve(
      ++reads === 1
        ? { requested: empty, pristine: baseline, identity }
        : { requested: matching, pristine: baseline, identity: { ...identity, pid: 43 } },
    );
  expect(await ensureBootstrapInitialized(exec, wanted, baseline, read)).toMatchObject({
    status: 'unverified',
    reason: 'read-failed',
    mayHaveChanged: true,
  });
});

it.each([baseline, pristine521, pristine610])(
  'initializes a pristine $version daemon once even after its startup tasks expire',
  async (trustedBaseline) => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    let reads = 0;
    const read = () =>
      Promise.resolve(
        ++reads === 1
          ? { requested: empty, pristine: { ...trustedBaseline, operations: {} }, identity }
          : { requested: matching, pristine: trustedBaseline, identity },
      );
    expect(await ensureBootstrapInitialized(exec, wanted, trustedBaseline, read)).toMatchObject({
      status: 'changed',
      evidence: { kind: 'initialization' },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.stdin).toEqual(wanted.bytes);
  },
);

it('selects a trusted baseline from the current observation before initialization', async () => {
  const exec: Exec = () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  let reads = 0;
  const read = () =>
    Promise.resolve(
      ++reads === 1
        ? { requested: empty, pristine: baseline, identity }
        : { requested: matching, pristine: baseline, identity },
    );
  const select = (observation: unknown): unknown =>
    observation === baseline ? baseline : undefined;
  expect(await ensureBootstrapInitialized(exec, wanted, select, read)).toMatchObject({
    status: 'changed',
  });
});

it('refuses an unrecognized baseline before preseed', async () => {
  let writes = 0;
  const exec: Exec = () => {
    writes++;
    throw new Error('unexpected write');
  };
  const read = () => Promise.resolve({ requested: empty, pristine: baseline, identity });
  expect(await ensureBootstrapInitialized(exec, wanted, () => undefined, read)).toMatchObject({
    status: 'failed',
    reason: 'unsupported-daemon',
    mayHaveChanged: false,
  });
  expect(writes).toBe(0);
});

it('does not report matching state for an unrecognized daemon', async () => {
  const exec: Exec = () => {
    throw new Error('unexpected write');
  };
  const read = () => Promise.resolve({ requested: matching, pristine: baseline, identity });
  expect(await ensureBootstrapInitialized(exec, wanted, () => undefined, read)).toMatchObject({
    status: 'failed',
    reason: 'unsupported-daemon',
    mayHaveChanged: false,
  });
});

it('refuses a partial existing state without dispatch', async () => {
  const exec: Exec = () => {
    throw new Error('unexpected write');
  };
  const read = () =>
    Promise.resolve({
      requested: empty,
      identity,
      pristine: { ...baseline, config: { 'user.note': 'retained' } },
    });
  expect(await ensureBootstrapInitialized(exec, wanted, baseline, read)).toMatchObject({
    status: 'conflict',
    reason: 'existing-state',
    mayHaveChanged: false,
  });
});

it('reports every differing path without exposing observed values', async () => {
  const exec: Exec = () => {
    throw new Error('unexpected write');
  };
  const read = () =>
    Promise.resolve({
      requested: empty,
      identity,
      pristine: { ...baseline, clustered: true, config: { 'user.note': 'secret' } },
    });
  const result = await ensureBootstrapInitialized(exec, wanted, baseline, read);
  expect(result).toMatchObject({
    status: 'conflict',
    evidence: {
      kind: 'pristine-mismatch',
      differences: [
        { path: '/clustered', observed: 'boolean', expected: 'boolean' },
        { path: '/config/user.note', observed: 'string', expected: 'missing' },
      ],
    },
  });
  expect(JSON.stringify(result)).not.toContain('secret');
});

it('does not initialize when a requested-state collection is malformed', async () => {
  let writes = 0;
  const exec: Exec = () => {
    writes++;
    throw new Error('unexpected write');
  };
  const read = () =>
    Promise.resolve({ requested: { ...empty, storagePools: null }, pristine: baseline, identity });
  expect(await ensureBootstrapInitialized(exec, wanted, baseline, read)).toMatchObject({
    status: 'failed',
    reason: 'read-failed',
    mayHaveChanged: false,
  });
  expect(writes).toBe(0);
});

it('reports a lost initialization reply without retry', async () => {
  let calls = 0;
  const exec: Exec = () => {
    calls++;
    throw new Error('lost');
  };
  const read = () => Promise.resolve({ requested: empty, pristine: baseline, identity });
  expect(await ensureBootstrapInitialized(exec, wanted, baseline, read)).toMatchObject({
    status: 'unverified',
    mayHaveChanged: true,
  });
  expect(calls).toBe(1);
});

it('observes a matching configuration without writing', async () => {
  const exec: Exec = () => {
    throw new Error('unexpected write');
  };
  const read = () => Promise.resolve({ requested: matching, pristine: baseline, identity });
  expect(await ensureBootstrapInitialized(exec, wanted, baseline, read)).toMatchObject({
    status: 'already-satisfied',
    evidence: { kind: 'initialization' },
  });
});

it('reports a mismatched read-back after an acknowledged initialization', async () => {
  const exec: Exec = () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  const read = () => Promise.resolve({ requested: empty, pristine: baseline, identity });
  expect(await ensureBootstrapInitialized(exec, wanted, baseline, read)).toMatchObject({
    status: 'unverified',
    reason: 'readback-mismatch',
    mayHaveChanged: true,
  });
});

it('reports a failed read-back after an acknowledged initialization', async () => {
  const exec: Exec = () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  let reads = 0;
  const read = () =>
    ++reads === 1
      ? Promise.resolve({ requested: empty, pristine: baseline, identity })
      : Promise.reject(new Error('unavailable'));
  expect(await ensureBootstrapInitialized(exec, wanted, baseline, read)).toMatchObject({
    status: 'unverified',
    reason: 'read-failed',
    mayHaveChanged: true,
  });
});

it('does not call the executor when the signal is already aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  const exec: Exec = () => {
    throw new Error('unexpected write');
  };
  const read = () => {
    throw new Error('unexpected read');
  };
  expect(
    await ensureBootstrapInitialized(exec, wanted, baseline, read, controller.signal),
  ).toMatchObject({ status: 'failed', reason: 'aborted', mayHaveChanged: false });
});
