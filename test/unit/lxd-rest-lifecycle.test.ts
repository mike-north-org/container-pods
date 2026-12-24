import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { lxdHttpFixture } from '../support/lxd-http-fixture.js';

it('sends explicit non-forcing stop and delete REST requests', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '{"type":"sync"}', stderr: '' });
  };
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'project-a'),
    project: 'project-a',
    canStart: () => true,
  });
  await driver.stop('ctr-1', { timeoutSeconds: 5 });
  await driver.remove('ctr-1');
  expect(calls[0]?.args).toContain('/1.0/instances/ctr-1/state?project=project-a');
  expect(calls[0]?.args).toContain('{"action":"stop","timeout":5,"force":false}');
  expect(calls[1]?.args).toContain('/1.0/instances/ctr-1?project=project-a');
  expect(calls[1]?.args).toContain('DELETE');
  expect(calls.every((call) => call.args?.[0] === 'LXC_ALIASES=1')).toBe(true);
});

it('uses an explicit forced stop request', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '{"type":"sync"}', stderr: '' });
  };
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  });
  await driver.forceStop('ctr-1');
  expect(calls[0]?.args).toContain('{"action":"stop","force":true}');
});
