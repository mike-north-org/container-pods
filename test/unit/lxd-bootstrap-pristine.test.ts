/** A missing collection or one altered value disqualifies pristine evidence. */
import { expect, it } from 'vitest';
import { isPristineObservation } from '../../src/lxd/bootstrap-pristine.js';

const baseline = {
  version: '5.21.0',
  clustered: false,
  config: {},
  projects: [{ name: 'default', config: { 'features.profiles': 'true' } }],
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

it('accepts an exact complete observation even when mapping key order differs', () => {
  expect(
    isPristineObservation(
      { ...baseline, projects: [{ config: { 'features.profiles': 'true' }, name: 'default' }] },
      baseline,
    ),
  ).toBe(true);
});

it('requires all default-project feature values and profile fields to stay unchanged', () => {
  const fixture = {
    ...baseline,
    projects: [
      {
        name: 'default',
        description: 'Default LXD project',
        config: {
          'features.images': 'true',
          'features.profiles': 'true',
          'features.storage.volumes': 'true',
          'features.storage.buckets': 'true',
          'features.networks': 'true',
          'features.networks.zones': 'true',
        },
      },
    ],
    profiles: [{ name: 'default', description: 'Default LXD profile', config: {}, devices: {} }],
  };
  expect(isPristineObservation(fixture, fixture)).toBe(true);
  expect(
    isPristineObservation(
      { ...fixture, profiles: [{ ...fixture.profiles[0], description: 'changed' }] },
      fixture,
    ),
  ).toBe(false);
  expect(
    isPristineObservation(
      {
        ...fixture,
        projects: [
          {
            ...fixture.projects[0],
            config: { ...fixture.projects[0]?.config, 'features.networks': 'false' },
          },
        ],
      },
      fixture,
    ),
  ).toBe(false);
});

it.each([
  { ...baseline, projects: [{ name: 'default' }] },
  { ...baseline, profiles: [{ name: 'default', config: {} }] },
  { ...baseline, profiles: [{ name: 'default', devices: {} }] },
  { ...baseline, projects: [{ name: 'default', config: null }] },
  { ...baseline, authGroups: [{ name: 'admins', description: 'Server administrators' }] },
])('rejects an incomplete baseline even when the observation matches it', (invalid) => {
  expect(isPristineObservation(invalid, invalid)).toBe(false);
});

it.each([
  { ...baseline, config: { 'core.https_address': ':8443' } },
  { ...baseline, profiles: [{ name: 'default', config: { 'user.note': 'changed' }, devices: {} }] },
  { ...baseline, images: [{ fingerprint: 'image' }] },
  { ...baseline, networkAcls: [{ name: 'rule' }] },
  { ...baseline, instances: [{ name: 'guest' }] },
  { ...baseline, storagePools: undefined },
  { ...baseline, clustered: true },
  { ...baseline, operations: { running: [{ id: 'operation' }] } },
  { ...baseline, identities: [{ name: 'other' }] },
  { ...baseline, version: '5.22.0' },
  { ...baseline, projects: [...baseline.projects, ...baseline.projects] },
])('refuses modified or incomplete observations', (observation) => {
  expect(isPristineObservation(observation, baseline)).toBe(false);
});
