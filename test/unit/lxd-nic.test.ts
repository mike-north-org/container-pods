import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { Exec, ExecRequest } from '../../src/exec.js';

it.each([
  ['inherited', false, 'override'],
  ['local', true, 'set'],
])('pins an %s NIC using %s ownership', async (_label, local, action) => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    const query = request.args?.includes('query');
    const nic = { type: 'nic', name: 'lan0' };
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: query
        ? JSON.stringify({
            devices: local ? { uplink: nic } : {},
            expanded_devices: { uplink: nic },
          })
        : '',
      stderr: '',
    });
  };
  const driver = createLxdDriver({ exec, project: 'project-a', canStart: () => true });
  await driver.pinIPv4('ctr-1', { device: 'uplink', address: '203.0.113.7' });
  expect(calls[0]?.args).toContain('/1.0/instances/ctr-1?project=project-a');
  expect(calls[1]?.args?.slice(4)).toEqual([
    'config',
    'device',
    action,
    '--',
    'ctr-1',
    'uplink',
    'ipv4.address=203.0.113.7',
  ]);
});
