/** Matching a requested preseed requires complete and unambiguous observations. */
import { expect, it } from 'vitest';
import { parseBootstrapPreseed } from '../../src/lxd/bootstrap-preseed.js';
import { matchesBootstrapPreseed } from '../../src/lxd/bootstrap-observation.js';

const wanted = parseBootstrapPreseed(`
config: {user.note: example}
storage_pools: [{name: pool, driver: dir}]
profiles:
  - name: default
    devices: {root: {type: disk, path: /, pool: pool}}
`);

it('accepts requested values alongside unrelated observed values', () => {
  expect(
    matchesBootstrapPreseed(wanted, {
      config: { 'user.note': 'example', 'user.other': 'kept' },
      storagePools: [
        { name: 'pool', driver: 'dir', config: { source: '/pool' }, status: 'Created' },
      ],
      profiles: [
        {
          name: 'default',
          config: {},
          devices: { root: { type: 'disk', path: '/', pool: 'pool', size: '1GiB' } },
        },
      ],
      networks: [],
      projects: [],
    }),
  ).toBe(true);
});

it.each([
  {
    config: { 'user.note': 'example' },
    storagePools: [],
    profiles: [],
    networks: [],
    projects: [],
  },
  {
    config: {},
    storagePools: [{ name: 'pool', driver: 'dir', config: {}, status: 'Created' }],
    profiles: [],
    networks: [],
    projects: [],
  },
  {
    config: { 'user.note': 'example' },
    storagePools: [
      { name: 'pool', driver: 'dir', config: {}, status: 'Created' },
      { name: 'pool', driver: 'dir', config: {}, status: 'Created' },
    ],
    profiles: [],
    networks: [],
    projects: [],
  },
  {
    config: { 'user.note': 'example' },
    storagePools: [{ name: 'pool', driver: 'dir', config: {} }],
    profiles: [],
    networks: [],
    projects: [],
  },
  {
    config: { 'user.note': 'example' },
    storagePools: [{ name: 'pool', driver: 'dir', config: {}, status: 'Created' }],
    profiles: [
      {
        name: 'default',
        config: {},
        devices: { root: { type: 'disk', path: '/', pool: 'other' } },
      },
    ],
    networks: [],
    projects: [],
  },
])('does not match incomplete, conflicting or ambiguous observations', (observed) => {
  expect(matchesBootstrapPreseed(wanted, observed)).toBe(false);
});
