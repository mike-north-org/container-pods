/** Lifecycle writes use the verified daemon's structured HTTP responses. */
import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { FakeLxd } from '../support/fake-lxd.js';
import type { ExecRequest } from '../../src/exec.js';

it('reports a structured server error after an observable stop as indeterminate', async () => {
  const fake = new FakeLxd('default');
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: async (request) => {
      if (request.command === 'curl' && request.args?.includes('PUT')) {
        await fake.exec(request);
        return {
          exitCode: 22,
          signal: null,
          stderr: '',
          stdout:
            'HTTP/1.1 500 Error\r\n\r\n{"type":"error","error_code":500,"error":"update failed"}',
        };
      }
      return fake.exec(request);
    },
  });
  await driver.launch('image', 'pod');
  await expect(driver.forceStop('pod')).rejects.toMatchObject({ outcome: 'indeterminate' });
  expect((await driver.get('pod'))?.status).toBe('stopped');
});

it('retains the daemon diagnostic when an accepted operation wait fails', async () => {
  const fake = new FakeLxd('default');
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: (request) => {
      if (request.command === 'curl' && request.args?.includes('PUT'))
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: 'HTTP/1.1 200 OK\r\n\r\n{"type":"async","operation":"/1.0/operations/abc"}',
        });
      if (request.command === 'curl' && request.args?.at(-1)?.includes('/operations/'))
        return Promise.resolve({
          exitCode: 22,
          signal: null,
          stderr: '',
          stdout:
            'HTTP/1.1 403 Forbidden\r\n\r\n{"type":"error","error_code":403,"error":"permission revoked while waiting"}',
        });
      return fake.exec(request);
    },
  });
  await expect(driver.forceStop('pod')).rejects.toMatchObject({
    outcome: 'indeterminate',
    message: expect.stringContaining('permission revoked while waiting') as string,
  });
});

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
