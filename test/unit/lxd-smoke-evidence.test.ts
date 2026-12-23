import { expect, it } from 'vitest';
import { hasPendingOperation } from '../../src/lxd/operations.js';
import {
  assertSampleProjection,
  selectOperationReference,
  backupDeleteReference,
} from '../support/lxd-smoke-evidence.js';

it('accepts the complete pending operation observation in the smoke assertion', () => {
  const selected = selectOperationReference(
    { resources: { instances: ['/1.0/instances/box'] } },
    '/1.0/instances/box',
  );
  expect(hasPendingOperation(JSON.stringify([selected]), 'box', 'default')).toEqual({
    pending: true,
    skipped: 0,
  });
});

it('isolates a child reference in its original resource key or metadata field', () => {
  const child = '/1.0/instances/box/snapshots/snap';
  expect(
    selectOperationReference({ resources: { snapshots: ['/1.0/instances/box', child] } }, child),
  ).toEqual({ status_code: 103, resources: { snapshots: [child] } });
  expect(selectOperationReference({ metadata: { original_entity_url: child } }, child)).toEqual({
    status_code: 103,
    metadata: { original_entity_url: child },
  });
  expect(() =>
    selectOperationReference({ resources: { instances: ['/1.0/instances/box'] } }, child),
  ).toThrow();
});

it('selects the backup deletion reference for the daemon version', () => {
  expect(backupDeleteReference('5.21.11', '/root', '/root/backups/a')).toBe('/root');
  expect(backupDeleteReference('6.10.3', '/root', '/root/backups/a')).toBe('/root/backups/a');
});

it('requires positive sampled counters and omission of ambiguous counters', () => {
  assertSampleProjection('{"cpu":{"usage":12},"memory":{"usage":34}}', {
    cpuNanoseconds: 12n,
    memoryBytes: 34,
  });
  expect(() => {
    assertSampleProjection('{"cpu":{"usage":12},"memory":{"usage":34}}', {});
  }).toThrow();
  assertSampleProjection('{"cpu":{"usage":0},"memory":{"usage":-1}}', {});
  expect(() => {
    assertSampleProjection('{"cpu":{"usage":0}}', { cpuNanoseconds: 0n });
  }).toThrow();
});

it('compares CPU against the exact integer token in the response', () => {
  assertSampleProjection('{"cpu":{"usage":9007199254740993},"memory":{"usage":34}}', {
    cpuNanoseconds: 9007199254740993n,
    memoryBytes: 34,
  });
});
