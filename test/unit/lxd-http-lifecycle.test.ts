/** Lifecycle writes use the verified daemon's structured HTTP responses. */
import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { FakeLxd } from '../support/fake-lxd.js';
import type { ExecRequest } from '../../src/exec.js';
import { runBareCommand } from '../../src/bare/command.js';
import { resolveLxdRemote } from '../../src/lxd/remote.js';
import { observeGuestEnvironment } from '../../src/template-probe.js';
import {
  parseProviderJson,
  providerDiagnosticText,
  providerError,
} from '../../src/mutation-error.js';

it('retains structured provider data when reporting diagnostic text', () => {
  expect(
    providerDiagnosticText(providerError('fixed', { stderr: 'provider-sentinel-42' })),
  ).toContain('provider-sentinel-42');
});

it('separates parser errors from fixed wording', () => {
  const sentinel = 'provider-sentinel-42';
  let failure: unknown;
  try {
    parseProviderJson(`{${sentinel}`);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).not.toContain(sentinel);
  expect((failure as { providerDiagnostic: unknown }).providerDiagnostic).toMatchObject({
    text: `{${sentinel}`,
  });
});

it.each(['bare command', 'remote discovery', 'guest environment'] as const)(
  'keeps %s provider text in a diagnostic field',
  async (kind) => {
    const sentinel = 'provider-sentinel-42';
    const exec = () => Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: sentinel });
    const error: unknown = await (
      kind === 'bare command'
        ? runBareCommand(exec, '/python', '', [])
        : kind === 'guest environment'
          ? observeGuestEnvironment(exec, 'pod')
          : resolveLxdRemote(exec)
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(sentinel);
    expect(error).toMatchObject({ providerDiagnostic: sentinel });
  },
);

it.each(['refusal', 'wait'] as const)(
  'keeps provider output outside the %s error message',
  async (phase) => {
    const fake = new FakeLxd('default');
    const sentinel = 'provider-sentinel-42';
    const driver = createLxdDriver({
      project: 'default',
      canStart: () => true,
      exec: (request) => {
        if (request.command === 'curl' && request.args?.includes('PUT'))
          return Promise.resolve(
            phase === 'refusal'
              ? {
                  exitCode: 22,
                  signal: null,
                  stderr: '',
                  stdout: `HTTP/1.1 403 Forbidden\r\n\r\n${JSON.stringify({ type: 'error', error_code: 403, error: sentinel })}`,
                }
              : {
                  exitCode: 0,
                  signal: null,
                  stderr: '',
                  stdout:
                    'HTTP/1.1 200 OK\r\n\r\n{"type":"async","operation":"/1.0/operations/abc"}',
                },
          );
        if (request.command === 'curl' && request.args?.at(-1)?.includes('/operations/'))
          return Promise.resolve({
            exitCode: 22,
            signal: null,
            stderr: '',
            stdout: `HTTP/1.1 403 Forbidden\r\n\r\n${JSON.stringify({ type: 'error', error: sentinel })}`,
          });
        return fake.exec(request);
      },
    });
    const error: unknown = await driver.forceStop('pod').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(sentinel);
    expect(providerDiagnosticText(error)).toContain(sentinel);
  },
);

it.each(['executor', 'malformed operation', 'failed operation'] as const)(
  'keeps %s diagnostics separate from the public error message',
  async (scenario) => {
    const sentinel = 'provider-sentinel-42';
    const cause = new Error(sentinel);
    const fake = new FakeLxd('default');
    const driver = createLxdDriver({
      project: 'default',
      canStart: () => true,
      exec: (request) => {
        if (request.command === 'curl' && request.args?.includes('PUT')) {
          if (scenario === 'executor') return Promise.reject(cause);
          return Promise.resolve({
            exitCode: 0,
            signal: null,
            stderr: '',
            stdout:
              'HTTP/1.1 202 Accepted\r\n\r\n{"type":"async","operation":"/1.0/operations/abc"}',
          });
        }
        if (request.command === 'curl' && request.args?.at(-1)?.includes('/operations/'))
          return Promise.resolve({
            exitCode: 0,
            signal: null,
            stderr: '',
            stdout: `HTTP/1.1 200 OK\r\n\r\n${scenario === 'malformed operation' ? `{${sentinel}` : JSON.stringify({ metadata: { status_code: 400, err: sentinel } })}`,
          });
        return fake.exec(request);
      },
    });
    const error: unknown = await driver.forceStop('pod').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(sentinel);
    expect(error).toMatchObject({ outcome: 'indeterminate' });
    if (scenario === 'executor') expect((error as Error).cause).toBe(cause);
    else if (scenario === 'malformed operation')
      expect(error).not.toHaveProperty('providerDiagnostic');
    else expect(providerDiagnosticText(error)).toContain(sentinel);
  },
);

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
    message: 'LXD operation wait failed',
    providerDiagnostic: 'permission revoked while waiting',
  });
});

it('omits unrelated wait response metadata from diagnostics', async () => {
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
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: 'HTTP/1.1 200 OK\r\n\r\n{"metadata":{"config":"private sentinel"}}',
        });
      return fake.exec(request);
    },
  });
  const error: unknown = await driver.forceStop('pod').catch((value: unknown) => value);
  expect(error).toMatchObject({ outcome: 'indeterminate', message: 'LXD operation wait failed' });
  expect(error).not.toHaveProperty('providerDiagnostic');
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
    message: 'LXD refused the request',
    providerDiagnostic: 'stop denied',
  });
  expect(
    calls.filter((call) => call.command === 'curl' && call.args?.includes('PUT')),
  ).toHaveLength(1);
  expect(calls.some((call) => call.args?.some((arg) => arg.includes('/operations/')))).toBe(false);
});
