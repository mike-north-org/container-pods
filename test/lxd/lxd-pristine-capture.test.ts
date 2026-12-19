/** Capture an uninitialized snap daemon's inventory for fixture review. */
import { writeFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { createLocalExec, type Exec } from '../../src/exec.js';
import { readBootstrapState } from '../../src/lxd/bootstrap-state.js';

it.skipIf(process.env.CONTAINER_PODS_CAPTURE_PRISTINE !== '1')(
  'captures the fresh daemon observation',
  async () => {
    const target = process.env.CONTAINER_PODS_PRISTINE_OUTPUT;
    if (!target) throw new Error('A fixture output path is required');
    const local = createLocalExec();
    const root: Exec = (request) =>
      local({
        ...request,
        command: 'sudo',
        args: ['--', request.command, ...(request.args ?? [])],
      });
    const state = await readBootstrapState(root);
    if (typeof state.pristine !== 'object' || state.pristine === null)
      throw new Error('Invalid inventory');
    const observed = state.pristine as Record<string, unknown>;
    expect(observed.config).toEqual({});
    for (const key of [
      'certificates',
      'identities',
      'identityProviderGroups',
      'storagePools',
      'networks',
      'networkAcls',
      'networkZones',
      'instances',
      'images',
      'imageAliases',
    ])
      expect(observed[key]).toEqual([]);
    expect(observed.projects).toEqual([
      {
        name: 'default',
        description: 'Default LXD project',
        used_by: ['/1.0/profiles/default'],
        config: {
          'features.images': 'true',
          'features.profiles': 'true',
          'features.storage.volumes': 'true',
          'features.storage.buckets': 'true',
          'features.networks': 'true',
          'features.networks.zones': 'true',
        },
      },
    ]);
    expect(observed.profiles).toEqual([
      {
        name: 'default',
        description: 'Default LXD profile',
        config: {},
        devices: {},
        project: 'default',
        used_by: [],
      },
    ]);
    expect(observed.authGroups).toEqual([
      {
        name: 'admins',
        description: 'Server administrators',
        identities: {},
        identity_provider_groups: null,
        permissions: [{ entity_type: 'server', url: '/1.0', entitlement: 'admin' }],
      },
    ]);
    expect(observed.operations).toEqual({});
    await writeFile(target, JSON.stringify(state.pristine, null, 2));
  },
);
