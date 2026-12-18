/** Preparation must observe isolation and readiness before claiming success. */
import { expect, it } from 'vitest';
import { createLxdDriver, parseNodeProfile } from '../../src/index.js';
import type { Exec, ExecRequest } from '../../src/exec.js';

it.each([
  [
    'projects',
    { name: 'entry', config: { 'user.key': 'wanted' } },
    { name: 'entry', config: { 'user.key': 'other' } },
  ],
  [
    'storagePools',
    { name: 'entry', driver: 'dir', config: { 'user.key': 'wanted' } },
    { name: 'entry', driver: 'dir', config: { 'user.key': 'other' }, status: 'Created' },
  ],
  [
    'networks',
    { name: 'entry', type: 'bridge', config: { 'user.key': 'wanted' } },
    {
      name: 'entry',
      type: 'bridge',
      config: { 'user.key': 'other' },
      status: 'Created',
      managed: true,
    },
  ],
  [
    'profiles',
    { name: 'entry', config: { 'user.key': 'wanted' }, devices: {} },
    { name: 'entry', config: { 'user.key': 'other' }, devices: {} },
  ],
])('never mutates an existing conflicting %s resource', async (kind, item, observed) => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    const path = request.args?.[3] ?? '';
    const value =
      path === '/1.0/projects/default'
        ? { config: { 'features.networks': 'true', 'features.profiles': 'true' } }
        : path.includes('recursion=1')
          ? [observed]
          : observed;
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(value),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({ [kind]: [item] });
  if (!parsed.ok) throw new Error(parsed.error);
  const driver = createLxdDriver({ exec, project: 'default', canStart: () => true });
  expect((await driver.prepare(parsed.value))[0]).toMatchObject({
    status: 'conflict',
    differingKeys: ['config.user.key'],
  });
  expect(calls.every((call) => !call.args?.includes('--request'))).toBe(true);
});

it('reports a post-create mismatch observed on read-back', async () => {
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    const value = args[3]?.includes('recursion=1')
      ? []
      : { name: 'entry', config: { 'user.key': 'normalized' } };
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(value),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({
    projects: [{ name: 'entry', config: { 'user.key': 'wanted', 'features.profiles': 'false' } }],
  });
  if (!parsed.ok) throw new Error(parsed.error);
  const driver = createLxdDriver({ exec, project: 'default', canStart: () => true });
  const outcome = (await driver.prepare(parsed.value))[0];
  expect(outcome?.status).toBe('conflict');
  if (outcome?.status === 'conflict') expect(outcome.differingKeys).toContain('config.user.key');
});

it.each(['bad project', 'bad/name', 'bad_name', '.', '*', '\ud800'])(
  'rejects invalid driver project %s',
  (project) => {
    const exec: Exec = () => {
      throw new Error('must not execute');
    };
    expect(() => createLxdDriver({ exec, project, canStart: () => true })).toThrow(
      'Invalid LXD project',
    );
  },
);

it('reports the implicit default profile created with a project', async () => {
  const resources: Record<string, unknown>[] = [];
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    if (args.includes('POST'))
      resources.push(JSON.parse(args[args.indexOf('--data') + 1] ?? '') as Record<string, unknown>);
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout: JSON.stringify(args[3]?.includes('/projects/work') ? resources[0] : resources),
    });
  };
  const parsed = parseNodeProfile({ projects: [{ name: 'work', config: {} }] });
  if (!parsed.ok) throw new Error(parsed.error);
  const driver = createLxdDriver({ exec, project: 'default', canStart: () => true });
  expect((await driver.prepare(parsed.value))[0]).toMatchObject({
    status: 'created',
    alsoCreated: [{ kind: 'profile', name: 'default' }],
  });
});

it('refuses a scoped profile when the project falls back to default', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({ config: { 'features.profiles': 'false' } }),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({ profiles: [{ name: 'dev', config: {}, devices: {} }] });
  if (!parsed.ok) throw new Error(parsed.error);
  const driver = createLxdDriver({ exec, project: 'isolated', canStart: () => true });
  const outcome = (await driver.prepare(parsed.value))[0];
  expect(outcome?.status).toBe('failed');
  if (outcome?.status === 'failed') expect(outcome.error).toContain('features.profiles');
  expect(calls.every((call) => !call.args?.includes('--request'))).toBe(true);
});

it('refuses non-ready pools even when listed configuration matches', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    const item = { name: 'pool', driver: 'dir', config: {}, status: 'Pending' };
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(request.args?.[3]?.includes('recursion=1') ? [item] : item),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({ storagePools: [{ name: 'pool', driver: 'dir', config: {} }] });
  if (!parsed.ok) throw new Error(parsed.error);
  const driver = createLxdDriver({ exec, project: 'default', canStart: () => true });
  expect((await driver.prepare(parsed.value))[0]?.status).toBe('failed');
  expect(calls.every((call) => !call.args?.includes('--request'))).toBe(true);
});

it('reports an unmanaged interface as a conflict without writing', async () => {
  const calls: ExecRequest[] = [];
  const item = { name: 'net', type: 'bridge', config: {}, managed: false };
  const exec: Exec = (request) => {
    calls.push(request);
    const path = request.args?.[3] ?? '';
    const value =
      path === '/1.0/projects/default'
        ? { config: {} }
        : path.includes('recursion=1')
          ? [item]
          : item;
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(value),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({ networks: [{ name: 'net', type: 'bridge', config: {} }] });
  if (!parsed.ok) throw new Error(parsed.error);
  const driver = createLxdDriver({ exec, project: 'default', canStart: () => true });
  expect((await driver.prepare(parsed.value))[0]).toMatchObject({
    status: 'conflict',
    differingKeys: ['managed'],
  });
  expect(calls.every((call) => !call.args?.includes('--request'))).toBe(true);
});

it('rejects an auto-generated network value before writing', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({ config: { 'features.networks': 'true' } }),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({
    networks: [{ name: 'net', type: 'bridge', config: { 'ipv4.address': 'auto' } }],
  });
  if (!parsed.ok) throw new Error(parsed.error);
  const driver = createLxdDriver({ exec, project: 'isolated', canStart: () => true });
  const outcome = (await driver.prepare(parsed.value))[0];
  expect(outcome?.status).toBe('failed');
  if (outcome?.status === 'failed') expect(outcome.error).toContain('auto');
  expect(calls.every((call) => !call.args?.includes('--request'))).toBe(true);
});
