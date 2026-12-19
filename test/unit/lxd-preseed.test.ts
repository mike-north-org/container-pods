/** Preseed validation preserves only data that can be checked after initialization. */
import { expect, it } from 'vitest';
import { parseBootstrapPreseed } from '../../src/lxd/bootstrap-preseed.js';

it('snapshots the original bytes and the requested pool', () => {
  const bytes = new TextEncoder().encode('storage_pools:\n  - name: pool\n    driver: dir\n');
  const parsed = parseBootstrapPreseed(bytes);
  bytes.fill(0);
  expect(new TextDecoder().decode(parsed.bytes)).toContain('name: pool');
  expect(parsed.storagePools).toEqual([{ name: 'pool', driver: 'dir', config: {} }]);
});

it('retains explicitly requested server, network and profile values for read-back', () => {
  const parsed = parseBootstrapPreseed(`
config:
  user.note: example
storage_pools:
  - name: pool
    driver: dir
networks:
  - name: bridge
    type: bridge
    config:
      ipv4.address: none
profiles:
  - name: default
    config:
      user.note: example
    devices:
      root:
        type: disk
        path: /
        pool: pool
`);
  expect(parsed.config).toEqual({ 'user.note': 'example' });
  expect(parsed.networks[0]).toMatchObject({ name: 'bridge', config: { 'ipv4.address': 'none' } });
  expect(parsed.profiles[0]?.devices.root).toEqual({ type: 'disk', path: '/', pool: 'pool' });
});

it.each([
  'storage_pools: []\nstorage_pools: []',
  'storage_pools: []',
  'cluster: {enabled: true}\nstorage_pools: [{name: pool, driver: dir}]',
  'storage_pools: [{name: pool, driver: dir, config: {size: 1}}]',
  'storage_pools: [{name: pool, driver: dir}, {name: pool, driver: dir}]',
  'storage_pools: [{name: pool, driver: dir}]\n---\n{}',
  'storage_pools: [{name: pool, driver: dir}]\nconfig: {key: one, key: two}',
  'storage_pools: [{name: pool, driver: dir}]\nprofiles: [{name: default, devices: {root: {type: disk, path: 1}}}]',
  'storage_pools: [{name: pool, driver: dir}]\nnetworks: [{name: n, type: bridge, config: {ipv4.address: auto}}]',
  'storage_pools: [{name: pool, driver: dir}]\nconfig: {__proto__: value}',
  'storage_pools: [{name: pool, driver: dir}]\nconfig: {1: value}',
  'storage_pools: &p [{name: pool, driver: dir}]\nprofiles: *p',
  'storage_pools: [{name: pool, driver: dir}]\nconfig: {key: null}',
  'storage_pools: [{name: pool, driver: dir}]\nconfig: null',
  'storage_pools: [{name: pool, driver: dir}]\nconfig: {core.https_address: ""}',
  'storage_pools: [{name: pool, driver: dir}]\nconfig: {core.trust_password: secret}',
  'storage_pools: [{name: pool, driver: dir, config: null}]',
  'storage_pools: [{name: pool, driver: dir}]\nprofiles: [{name: default, devices: null}]',
  'storage_pools: [{name: pool, driver: dir}]\nnetworks: null',
])('rejects unsupported or ambiguous input: %s', (input) => {
  expect(() => parseBootstrapPreseed(input)).toThrow(TypeError);
});

it('rejects malformed UTF-8 rather than replacing bytes', () => {
  expect(() => parseBootstrapPreseed(new Uint8Array([0xff]))).toThrow(TypeError);
});

it('rejects oversized input before parsing', () => {
  expect(() => parseBootstrapPreseed(new Uint8Array(1_048_577))).toThrow(TypeError);
});
