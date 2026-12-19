/** Cleanup ownership derives only from explicit preparation receipts. */
import { expect, it } from 'vitest';
import { recordPreparationOwnership, type OwnedResource } from '../support/prepare-ownership.js';

it('records acknowledged creates and implicit profiles with their exact scopes', () => {
  const owned = new Map<string, OwnedResource>();
  recordPreparationOwnership(
    owned,
    [
      {
        kind: 'projects',
        name: 'project',
        status: 'created',
        alsoCreated: [{ kind: 'profile', name: 'default' }],
      },
      { kind: 'storagePools', name: 'pool', status: 'created-mismatch', differingKeys: ['driver'] },
      {
        kind: 'networks',
        name: 'bridge',
        status: 'created-unverified',
        error: 'read failed',
        outcome: 'indeterminate',
        cause: new Error('read failed'),
      },
      { kind: 'profiles', name: 'present', status: 'present' },
      { kind: 'profiles', name: 'conflict', status: 'conflict', differingKeys: ['config'] },
      {
        kind: 'profiles',
        name: 'failed',
        status: 'failed',
        error: 'failed',
        outcome: 'not-applied',
        cause: new Error('failed'),
      },
    ],
    'scope',
  );
  expect([...owned.values()]).toEqual([
    { path: '/1.0/projects', name: 'project' },
    { path: '/1.0/profiles', name: 'default', scope: 'project', implicit: true },
    { path: '/1.0/storage-pools', name: 'pool' },
    { path: '/1.0/networks', name: 'bridge', scope: 'scope' },
  ]);
});

it('never infers ownership from the same name in another project', () => {
  const owned = new Map<string, OwnedResource>();
  recordPreparationOwnership(
    owned,
    [{ kind: 'profiles', name: 'dev', status: 'created' }],
    'isolated',
  );
  expect([...owned.values()]).toEqual([{ path: '/1.0/profiles', name: 'dev', scope: 'isolated' }]);
});
