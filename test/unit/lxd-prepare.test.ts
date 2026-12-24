/** Preparation must never replace an existing differing resource. */
import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { lxdHttpFixture } from '../support/lxd-http-fixture.js';
import { parseNodeProfile } from '../../src/node-profile.js';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { FakeLxd } from '../support/fake-lxd.js';

it('sends preparation reads and writes to the explicit remote', async () => {
  const calls: ExecRequest[] = [];
  const fake: Exec = (request) => {
    const args = request.args ?? [];
    const path = args.at(-1) ?? '';
    const stdout = path.includes('/storage-pools/pool')
      ? '{"name":"pool","driver":"dir","config":{},"status":"Created"}'
      : '[]';
    return Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
  };
  const routed = lxdHttpFixture(fake, 'scope');
  const exec: Exec = (request) => {
    calls.push(request);
    if (request.command === 'env' && request.args?.at(-1) === 'node:/1.0?project=scope')
      return routed({ ...request, args: [...request.args.slice(0, -1), '/1.0?project=scope'] });
    return routed(request);
  };
  const profile = parseNodeProfile({ storagePools: [{ name: 'pool', driver: 'dir', config: {} }] });
  if (!profile.ok) throw new Error(profile.error);
  const driver = createLxdDriver({
    exec,
    project: 'scope',
    canStart: () => true,
    connection: { remote: 'node', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
  });
  expect((await driver.prepare(profile.value))[0]).toEqual({
    kind: 'storagePools',
    name: 'pool',
    status: 'created',
  });
  const write = calls.filter((call) => call.command === 'curl' && call.args?.includes('POST'));
  expect(write).toHaveLength(1);
  expect(write[0]?.args).toContain('/run/lxd/socket');
  expect(write[0]?.args?.at(-1)).toBe('http://lxd/1.0/storage-pools?project=scope');
  expect(JSON.parse(String(write[0]?.stdin))).toMatchObject({ name: 'pool', driver: 'dir' });
  expect(calls.some((call) => call.args?.includes('node:/1.0/storage-pools?recursion=1'))).toBe(
    true,
  );
  expect(calls.some((call) => call.args?.includes('node:/1.0/storage-pools/pool'))).toBe(true);
});

it.each(['preflight', 'write'] as const)(
  'classifies a preparation %s failure at its dispatch boundary',
  async (phase) => {
    const cause = new Error(`${phase} unavailable`);
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      if (phase === 'preflight' || request.args?.includes('POST')) return Promise.reject(cause);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '[]', stderr: '' });
    };
    const profile = parseNodeProfile({
      storagePools: [{ name: 'pool', driver: 'dir', config: {} }],
    });
    if (!profile.ok) throw new Error(profile.error);
    const driver = createLxdDriver({
      exec: lxdHttpFixture(exec, 'default'),
      project: 'default',
      canStart: () => true,
    });
    expect(await driver.prepare(profile.value)).toMatchObject([
      { status: 'failed', outcome: phase === 'preflight' ? 'not-applied' : 'indeterminate', cause },
    ]);
    expect(calls.filter((call) => call.args?.includes('POST'))).toHaveLength(
      phase === 'preflight' ? 0 : 1,
    );
  },
);

it('does not expose submitted configuration in preparation diagnostics', async () => {
  const cause = new Error('provider diagnostic secret-value');
  const profile = parseNodeProfile({
    storagePools: [{ name: 'pool', driver: 'dir', config: { 'user.token': 'secret-value' } }],
  });
  if (!profile.ok) throw new Error(profile.error);
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: lxdHttpFixture(
      (request) =>
        request.args?.includes('POST')
          ? Promise.reject(cause)
          : Promise.resolve({ exitCode: 0, signal: null, stdout: '[]', stderr: '' }),
      'default',
    ),
  });
  const result = await driver.prepare(profile.value);
  expect(result[0]).toMatchObject({
    status: 'failed',
    outcome: 'indeterminate',
    error: 'Preparation failed',
  });
  expect(String(result[0]?.status === 'failed' && result[0].error)).not.toContain('secret-value');
  if (result[0]?.status !== 'failed') throw new Error('Expected failure');
  expect(result[0].cause).toBe(cause);
});

it('does not compose config echoed by a failed preparation read', async () => {
  const secret = 'secret-value';
  const profile = parseNodeProfile({
    storagePools: [{ name: 'pool', driver: 'dir', config: { 'user.token': secret } }],
  });
  if (!profile.ok) throw new Error(profile.error);
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () =>
      Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: `diagnostic ${secret}` }),
  });
  const result = await driver.prepare(profile.value);
  expect(result[0]?.status).toBe('failed');
  if (result[0]?.status !== 'failed') throw new Error('Expected failure');
  expect(result[0].error).not.toContain(secret);
  expect(String(result[0].cause)).not.toContain(secret);
});

it('prepares each resource kind through the fake LXD and repeats without writes', async () => {
  const fake = new FakeLxd('scope');
  const driver = createLxdDriver({ exec: fake.exec, project: 'scope', canStart: () => true });
  const parsed = parseNodeProfile({
    projects: [{ name: 'project', config: {} }],
    storagePools: [{ name: 'pool', driver: 'dir', config: {} }],
    networks: [{ name: 'net', type: 'bridge', config: {} }],
    profiles: [{ name: 'dev', config: {}, devices: {} }],
  });
  if (!parsed.ok) throw new Error(parsed.error);
  expect((await driver.prepare(parsed.value)).map((item) => item.status)).toEqual(
    Array(4).fill('created'),
  );
  expect((await driver.prepare(parsed.value)).map((item) => item.status)).toEqual(
    Array(4).fill('present'),
  );
  expect(fake.writes).toBe(4);
});

it('creates absent resources, compares listed keys, and continues after failures', async () => {
  const calls: ExecRequest[] = [];
  const created: Record<string, unknown>[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    const path = request.args?.at(-1) ?? '';
    const post = request.args?.includes('POST');
    if (path.startsWith('/1.0/profiles/default?project='))
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '{"name":"default"}',
        stderr: '',
      });
    if (post) {
      const args = request.args ?? [];
      created.push(JSON.parse(args[args.indexOf('--data') + 1] ?? '') as Record<string, unknown>);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '{"type":"sync"}', stderr: '' });
    }
    if (path === '/1.0/projects/scope')
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({ config: { 'features.profiles': 'true' } }),
        stderr: '',
      });
    if (path.startsWith('/1.0/storage-pools'))
      return Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: 'unavailable' });
    const existing = path.startsWith('/1.0/projects')
      ? [
          { name: 'same', config: { wanted: 'yes', extra: 'retained' } },
          { name: 'different', config: { wanted: 'no' } },
        ]
      : [];
    const match = /\/(same|different|new|dev)(?:\?|$)/.exec(path);
    const read = match
      ? [...existing, ...created].find((item) => item.name === match[1])
      : undefined;
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(read ?? existing),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({
    projects: [
      { name: 'same', config: { wanted: 'yes' } },
      { name: 'different', config: { wanted: 'yes' } },
      { name: 'new', config: { wanted: 'yes' } },
    ],
    storagePools: [{ name: 'pool', driver: 'dir', config: {} }],
    profiles: [{ name: 'dev', config: {}, devices: {} }],
  });
  if (!parsed.ok) throw new Error(parsed.error);
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'scope'),
    project: 'scope',
    canStart: () => true,
  });
  const result = await driver.prepare(parsed.value);
  expect(result.map((item) => item.status)).toEqual([
    'present',
    'conflict',
    'created',
    'failed',
    'created',
  ]);
  expect(result[1]).toMatchObject({ differingKeys: ['config.wanted'] });
  const writes = calls.filter((call) => call.args?.includes('POST'));
  expect(writes).toHaveLength(2);
  expect(writes.every((call) => call.command === 'env' && call.args?.[0] === 'LXC_ALIASES=1')).toBe(
    true,
  );
  expect(writes.some((call) => call.args?.at(-1)?.includes('/profiles?project=scope'))).toBe(true);
  const args = writes[0]?.args ?? [];
  expect(JSON.parse(args[args.indexOf('--data') + 1] ?? '')).toEqual({
    name: 'new',
    config: { wanted: 'yes' },
  });
});

it('is repeatable and reports a changed listed key without writing', async () => {
  const resources: Record<string, unknown>[] = [];
  let writes = 0;
  const exec: Exec = (request) => {
    if (request.args?.at(-1)?.startsWith('/1.0/profiles/default?project='))
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '{"name":"default"}',
        stderr: '',
      });
    if (request.args?.includes('POST')) {
      writes++;
      const args = request.args ?? [];
      resources.push(JSON.parse(args[args.indexOf('--data') + 1] ?? '') as Record<string, unknown>);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '{"type":"sync"}', stderr: '' });
    }
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(
        request.args?.at(-1)?.includes('/projects/work') ? resources[0] : resources,
      ),
      stderr: '',
    });
  };
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'scope'),
    project: 'scope',
    canStart: () => true,
  });
  const first = parseNodeProfile({
    projects: [{ name: 'work', config: { 'features.images': 'true' } }],
  });
  const changed = parseNodeProfile({
    projects: [{ name: 'work', config: { 'features.images': 'false' } }],
  });
  if (!first.ok || !changed.ok) throw new Error('Invalid fixture');
  expect((await driver.prepare(first.value))[0]?.status).toBe('created');
  expect((await driver.prepare(first.value))[0]?.status).toBe('present');
  expect((await driver.prepare(changed.value))[0]).toMatchObject({
    status: 'conflict',
    differingKeys: ['config.features.images'],
  });
  expect(writes).toBe(1);
});

it('does not create from an incomplete resource listing', async () => {
  let writes = 0;
  const exec: Exec = (request) => {
    if (request.args?.includes('POST')) writes++;
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '[{}]', stderr: '' });
  };
  const profile = parseNodeProfile({ projects: [{ name: 'work', config: {} }] });
  if (!profile.ok) throw new Error(profile.error);
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'scope'),
    project: 'scope',
    canStart: () => true,
  });
  expect((await driver.prepare(profile.value))[0]?.status).toBe('failed');
  expect(writes).toBe(0);
});
