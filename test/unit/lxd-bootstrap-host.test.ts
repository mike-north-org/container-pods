/** Host stages stop on failed prerequisites and preserve ordered outcomes. */
import { expect, it } from 'vitest';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { runBootstrapHost } from '../../src/lxd/bootstrap-host.js';
import { validateBootstrapOptions } from '../../src/lxd/bootstrap-options.js';

const input = (exec: Exec) => ({
  ...validateBootstrapOptions({
    rootExec: exec,
    snapd: { kind: 'require-present' },
    channel: '5.21/stable',
    preseed: 'storage_pools: [{name: pool, driver: dir}]',
    exclusiveInitialization: true,
    readyTimeoutSeconds: 60,
  }),
  accessRequested: false,
});

it('skips all dependent work when snapd cannot be contacted', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: '' });
  };
  const { outcomes } = await runBootstrapHost(exec, input(exec), {}, () => {
    throw new Error('unexpected read');
  });
  expect(calls.map((request) => request.command)).toEqual(['curl']);
  expect(outcomes.map((item) => item.step)).toEqual([
    'snapd',
    'install',
    'ready',
    'initialize',
    'membership',
    'verify-access',
  ]);
  expect(outcomes.map((item) => item.status)).toEqual([
    'failed',
    'skipped',
    'skipped',
    'skipped',
    'skipped',
    'skipped',
  ]);
});

it('does not initialize after a channel conflict', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    const stdout = request.args?.at(-1)?.endsWith('/v2/system-info')
      ? JSON.stringify({ type: 'sync', 'status-code': 200, result: { version: '2' } })
      : JSON.stringify({
          type: 'sync',
          'status-code': 200,
          result: [{ name: 'lxd', revision: '123', 'tracking-channel': 'latest/stable' }],
        });
    return Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
  };
  const { outcomes } = await runBootstrapHost(exec, input(exec), {}, () => {
    throw new Error('unexpected read');
  });
  expect(outcomes[1]).toMatchObject({ status: 'conflict', reason: 'wrong-channel' });
  expect(calls).toHaveLength(2);
  expect(outcomes[3]).toMatchObject({ status: 'skipped', reason: 'blocked' });
});

it('runs an absent snap through initialization and verifies the result', async () => {
  const calls: ExecRequest[] = [];
  let installed = false;
  let initialized = false;
  const exec: Exec = (request) => {
    calls.push(request);
    let stdout = '';
    if (request.command === 'snap' && request.args?.[0] === 'install') installed = true;
    if (request.command === 'curl' && request.args?.at(-1)?.endsWith('/v2/snaps'))
      stdout = JSON.stringify({
        type: 'sync',
        'status-code': 200,
        result: installed
          ? [{ name: 'lxd', revision: '123', 'tracking-channel': '5.21/stable' }]
          : [],
      });
    if (request.command === 'curl' && request.args?.at(-1)?.endsWith('/v2/system-info'))
      stdout = JSON.stringify({ type: 'sync', 'status-code': 200, result: { version: '2' } });
    if (
      request.command === 'curl' &&
      request.args?.includes('/var/snap/lxd/common/lxd/unix.socket')
    )
      stdout = JSON.stringify({
        type: 'sync',
        status_code: 200,
        metadata: {
          auth: 'trusted',
          environment: {
            server_version: '5.21.0',
            server_clustered: false,
            certificate_fingerprint: 'fixture-fingerprint',
            server_pid: 42,
          },
        },
      });
    if (request.command === 'env' && request.args?.includes('init')) initialized = true;
    if (request.command === 'getent')
      stdout = request.args?.includes('passwd')
        ? 'worker:x:1001:1001::/home/worker:/bin/sh\n'
        : 'lxd:x:125:\n';
    if (request.command === 'stat') stdout = 'c1ff:125\n';
    if (request.command === 'id') stdout = '1001 125\n';
    return Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
  };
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
  const read = () =>
    Promise.resolve({
      pristine: baseline,
      identity: { fingerprint: 'fixture-fingerprint', pid: 42 },
      requested: {
        config: {},
        projects: [],
        profiles: [],
        networks: [],
        storagePools: initialized
          ? [{ name: 'pool', driver: 'dir', config: {}, status: 'Created' }]
          : [],
      },
    });
  const { outcomes } = await runBootstrapHost(exec, input(exec), baseline, read);
  expect(outcomes.map((item) => item.status)).toEqual([
    'already-satisfied',
    'changed',
    'already-satisfied',
    'changed',
    'skipped',
    'skipped',
  ]);
  const { outcomes: repeated } = await runBootstrapHost(exec, input(exec), baseline, read);
  expect(repeated.map((item) => item.status)).toEqual([
    'already-satisfied',
    'already-satisfied',
    'already-satisfied',
    'already-satisfied',
    'skipped',
    'skipped',
  ]);
  expect(
    calls.filter((item) => item.command === 'snap' && item.args?.[0] === 'install'),
  ).toHaveLength(1);
  expect(calls.filter((item) => item.args?.includes('init'))).toHaveLength(1);
  const withAccess = {
    ...input(exec),
    membership: { account: 'worker', group: 'lxd' },
    accessRequested: true,
  };
  const hostResult = await runBootstrapHost(exec, withAccess, baseline, read);
  expect(hostResult.outcomes.at(-1)).toMatchObject({
    step: 'membership',
    status: 'already-satisfied',
  });
  expect(hostResult.accessIdentity).toEqual({
    account: 'worker',
    group: 'lxd',
    uid: '1001',
    gid: '125',
    daemonVersion: '5.21.0',
    daemonFingerprint: 'fixture-fingerprint',
    daemonPid: 42,
  });
});
