/** Lifecycle writes use the verified daemon's structured HTTP responses. */
import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { FakeLxd } from '../support/fake-lxd.js';
import type { ExecRequest } from '../../src/exec.js';

it('classifies a structured HTTP stop refusal and never sends a wait', async () => {
  const fake = new FakeLxd('default');
  const calls: ExecRequest[] = [];
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: (request) => {
      calls.push(request);
      if (request.command === 'curl' && request.args?.includes('PUT'))
        return Promise.resolve({
          exitCode: 22,
          signal: null,
          stderr: '',
          stdout:
            'HTTP/1.1 403 Forbidden\r\n\r\n{"type":"error","error_code":403,"error":"stop denied"}',
        });
      return fake.exec(request);
    },
  });
  await expect(driver.forceStop('pod')).rejects.toMatchObject({
    outcome: 'failed',
    message: 'stop denied',
  });
  expect(
    calls.filter((call) => call.command === 'curl' && call.args?.includes('PUT')),
  ).toHaveLength(1);
  expect(calls.some((call) => call.args?.some((arg) => arg.includes('/operations/')))).toBe(false);
});
