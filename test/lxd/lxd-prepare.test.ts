/** Live REST preparation and checked removal of independently named resources. */
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { createLocalExec, createLxdDriver, parseNodeProfile } from '../../src/index.js';

it('prepares, repeats and detects a conflict', async () => {
  const suffix = randomBytes(8).toString('hex');
  const project = `ctp-p-${suffix}`;
  const pool = `ctp-s-${suffix}`;
  const profile = `ctp-r-${suffix}`;
  const exec = createLocalExec();
  const driver = createLxdDriver({ exec, project: 'default', canStart: () => true });
  const input = {
    projects: [{ name: project, config: { 'features.images': 'false' } }],
    storagePools: [{ name: pool, driver: 'dir', config: {} }],
    profiles: [{ name: profile, config: { 'user.test': 'first' }, devices: {} }],
  };
  const parsed = parseNodeProfile(input);
  if (!parsed.ok) throw new Error(parsed.error);
  const created: string[] = [];
  try {
    const initial = await driver.prepare(parsed.value);
    for (const result of initial) if (result.status === 'created') created.push(result.kind);
    expect(initial.map((result) => result.status)).toEqual(['created', 'created', 'created']);
    expect((await driver.prepare(parsed.value)).map((result) => result.status)).toEqual([
      'present',
      'present',
      'present',
    ]);
    const changed = parseNodeProfile({
      profiles: [{ name: profile, config: { 'user.test': 'second' }, devices: {} }],
    });
    if (!changed.ok) throw new Error(changed.error);
    expect((await driver.prepare(changed.value))[0]).toMatchObject({
      status: 'conflict',
      differingKeys: ['config.user.test'],
    });
  } finally {
    const paths: Record<string, string> = {
      profiles: `/1.0/profiles/${profile}?project=default`,
      storagePools: `/1.0/storage-pools/${pool}`,
      projects: `/1.0/projects/${project}`,
    };
    const errors: string[] = [];
    for (const kind of created.reverse()) {
      const path = paths[kind];
      if (!path) {
        errors.push(`Unknown cleanup resource: ${kind}`);
        continue;
      }
      const result = await exec({
        command: 'env',
        args: ['LXC_ALIASES=1', 'lxc', 'query', path, '--request', 'DELETE', '--wait'],
      });
      if (result.exitCode !== 0) errors.push(`${kind}: ${result.stderr}`);
    }
    expect(errors).toEqual([]);
  }
}, 120000);
