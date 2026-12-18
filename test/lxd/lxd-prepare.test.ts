/** Live preparation includes project-isolated resources and verified cleanup. */
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { createLocalExec, createLxdDriver, parseNodeProfile } from '../../src/index.js';

it('prepares isolated resources, repeats and detects conflict', async () => {
  const suffix = randomBytes(8).toString('hex');
  const project = `ctp-p-${suffix}`;
  const pool = `ctp-s-${suffix}`;
  const network = `ctn${suffix.slice(0, 12)}`;
  const profile = `ctp-r-${suffix}`;
  const exec = createLocalExec();
  const global = createLxdDriver({ exec, project: 'default', canStart: () => true });
  let scopedWrites = 0;
  const scoped = createLxdDriver({
    exec: (request) => {
      if (request.args?.includes('--request')) scopedWrites++;
      return exec(request);
    },
    project,
    canStart: () => true,
  });
  const resources = [
    { path: '/1.0/profiles', name: profile, scope: project },
    { path: '/1.0/profiles', name: profile, scope: 'default' },
    { path: '/1.0/networks', name: network, scope: 'default' },
    { path: '/1.0/storage-pools', name: pool },
    { path: '/1.0/projects', name: project },
  ];
  const query = async (path: string, method?: string): Promise<string> => {
    const result = await exec({
      command: 'env',
      args: [
        'LXC_ALIASES=1',
        'lxc',
        'query',
        path,
        ...(method ? ['--request', method, '--wait'] : []),
      ],
    });
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout;
  };
  const list = async (path: string, scope?: string): Promise<string[]> => {
    const value: unknown = JSON.parse(
      await query(`${path}?recursion=1${scope ? `&project=${scope}` : ''}`),
    );
    if (!Array.isArray(value)) throw new Error('Invalid cleanup listing');
    return value.map((item: unknown) => {
      if (
        typeof item !== 'object' ||
        item === null ||
        !('name' in item) ||
        typeof item.name !== 'string'
      )
        throw new Error('Invalid cleanup entry');
      return item.name;
    });
  };
  // An absent project also establishes that its isolated profile cannot exist.
  // Check every name before entering cleanup, so a collision is never deleted.
  expect(await list('/1.0/projects')).not.toContain(project);
  expect(await list('/1.0/storage-pools')).not.toContain(pool);
  expect(await list('/1.0/networks', 'default')).not.toContain(network);
  expect(await list('/1.0/profiles', 'default')).not.toContain(profile);
  try {
    const first = parseNodeProfile({
      projects: [
        { name: project, config: { 'features.networks': 'false', 'features.profiles': 'true' } },
      ],
      storagePools: [{ name: pool, driver: 'dir', config: {} }],
    });
    if (!first.ok) throw new Error(first.error);
    const initial = await global.prepare(first.value);
    expect(initial.map((item) => item.status)).toEqual(['created', 'created']);
    expect(initial[0]).toMatchObject({ alsoCreated: [{ kind: 'profile', name: 'default' }] });
    const bridge = parseNodeProfile({
      networks: [
        {
          name: network,
          type: 'bridge',
          config: { 'ipv4.address': 'none', 'ipv6.address': 'none', 'user.test': 'first' },
        },
      ],
    });
    if (!bridge.ok) throw new Error(bridge.error);
    const before = scopedWrites;
    expect((await scoped.prepare(bridge.value))[0]?.status).toBe('failed');
    expect(scopedWrites).toBe(before);
    expect((await global.prepare(bridge.value))[0]?.status).toBe('created');
    expect((await global.prepare(bridge.value))[0]?.status).toBe('present');
    const changedBridge = parseNodeProfile({
      networks: [{ name: network, type: 'bridge', config: { 'user.test': 'second' } }],
    });
    if (!changedBridge.ok) throw new Error(changedBridge.error);
    expect((await global.prepare(changedBridge.value))[0]).toMatchObject({
      status: 'conflict',
      differingKeys: ['config.user.test'],
    });
    const second = parseNodeProfile({
      profiles: [{ name: profile, config: { 'user.test': 'first' }, devices: {} }],
    });
    if (!second.ok) throw new Error(second.error);
    expect((await scoped.prepare(second.value)).map((item) => item.status)).toEqual(['created']);
    expect(await list('/1.0/profiles', project)).toContain(profile);
    expect(await list('/1.0/profiles', 'default')).not.toContain(profile);
    expect((await global.prepare(first.value)).map((item) => item.status)).toEqual([
      'present',
      'present',
    ]);
    expect((await scoped.prepare(second.value)).map((item) => item.status)).toEqual(['present']);
    const changed = parseNodeProfile({
      profiles: [{ name: profile, config: { 'user.test': 'second' }, devices: {} }],
    });
    if (!changed.ok) throw new Error(changed.error);
    expect((await scoped.prepare(changed.value))[0]).toMatchObject({
      status: 'conflict',
      differingKeys: ['config.user.test'],
    });
  } finally {
    const errors: string[] = [];
    for (const resource of resources) {
      try {
        if (resource.scope === project && !(await list('/1.0/projects')).includes(project))
          continue;
        if ((await list(resource.path, resource.scope)).includes(resource.name)) {
          await query(
            `${resource.path}/${resource.name}${resource.scope ? `?project=${resource.scope}` : ''}`,
            'DELETE',
          );
        }
        if ((await list(resource.path, resource.scope)).includes(resource.name))
          errors.push(`${resource.name} remains`);
      } catch (error) {
        errors.push(String(error));
      }
    }
    expect(errors).toEqual([]);
  }
}, 180000);
