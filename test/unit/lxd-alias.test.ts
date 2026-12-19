import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { withLocalRemote } from '../support/lxd-remote.js';

it('suppresses client aliases without replacing the inherited environment', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  };
  const driver = createLxdDriver({
    exec: withLocalRemote(exec),
    project: 'project-a',
    canStart: () => true,
  });
  await driver.stop('ctr-1', { timeoutSeconds: 12 });
  expect(calls[0]).toEqual({
    command: 'env',
    args: [
      'LXC_ALIASES=1',
      'lxc',
      'query',
      'local:/1.0/instances/ctr-1/state?project=project-a',
      '--request',
      'PUT',
      '--data',
      '{"action":"stop","timeout":12,"force":false}',
      '--wait',
    ],
  });
});
