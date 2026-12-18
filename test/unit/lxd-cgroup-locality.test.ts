/** Host PID observations are meaningful only on the instance's hosting node. */
import { expect, it } from 'vitest';
import { isLocalCgroupHost } from '../../src/lxd/cgroup-locality.js';

it('requires a local socket and confirms the cluster member', () => {
  expect(isLocalCgroupHost(true, false, undefined, undefined)).toBe(true);
  expect(isLocalCgroupHost(false, false, undefined, undefined)).toBe(false);
  expect(isLocalCgroupHost(true, true, 'node-a', 'node-a')).toBe(true);
  expect(isLocalCgroupHost(true, true, 'node-a', 'node-b')).toBe(false);
  expect(isLocalCgroupHost(true, true, undefined, undefined)).toBe(false);
  expect(isLocalCgroupHost(true, undefined, undefined, undefined)).toBe(false);
  expect(isLocalCgroupHost(true, 'false', undefined, undefined)).toBe(false);
});
