/** The init process may live below the container's limiting cgroup. */
import { expect, it } from 'vitest';
import { payloadCgroup } from '../../src/lxd/cgroup-path.js';

it('identifies the container payload root from init membership', () => {
  expect(payloadCgroup('/lxc.payload.pod/init.scope', 'default', 'pod')).toBe('/lxc.payload.pod');
  expect(payloadCgroup('/lxc.payload.other/init.scope', 'default', 'pod')).toBeUndefined();
  expect(payloadCgroup('/../../outside', 'default', 'pod')).toBeUndefined();
  expect(payloadCgroup('/lxc.payload.work_pod/init.scope', 'work', 'pod')).toBe(
    '/lxc.payload.work_pod',
  );
  expect(payloadCgroup('/lxc.payload.other_pod/init.scope', 'work', 'pod')).toBeUndefined();
  expect(payloadCgroup('/lxc.payload.work_pod/../../outside', 'work', 'pod')).toBeUndefined();
  expect(
    payloadCgroup('/lxc.payload.work_pod/lxc.payload.work_pod', 'work', 'pod'),
  ).toBeUndefined();
  expect(payloadCgroup('/lxc.payload.work_pod-extra/init.scope', 'work', 'pod')).toBeUndefined();
  expect(payloadCgroup('/lxc.payload.work_pod-2/init.scope', 'work', 'pod')).toBe(
    '/lxc.payload.work_pod-2',
  );
  expect(payloadCgroup('/lxc.payload.work_pod/workload/init.scope', 'work', 'pod')).toBeUndefined();
  expect(payloadCgroup('/lxc.payload.work_pod//init.scope', 'work', 'pod')).toBeUndefined();
  expect(payloadCgroup('lxc.payload.work_pod/init.scope', 'work', 'pod')).toBeUndefined();
  expect(payloadCgroup('/lxc.payload.work_pod/./init.scope', 'work', 'pod')).toBeUndefined();
});
