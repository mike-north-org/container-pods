/** Lifecycle requests distinguish daemon refusal from an uncertain accepted operation. */
import { expect, it } from 'vitest';
import { createLxdDriver, LxdCreateIndeterminateError } from '../../src/lxd-driver.js';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { FakeLxd } from '../support/fake-lxd.js';

/** Supply real preflight observations before intercepting the HTTP mutation or wait. */
function boundaryExec(project: string, handle: Exec): Exec {
  const fake = new FakeLxd(project);
  return (request) => {
    const args = request.args ?? [];
    const url = args.at(-1) ?? '';
    if (request.command === 'curl' && (args.includes('--request') || url.includes('/operations/')))
      return handle(request);
    return fake.exec(request);
  };
}

it('exercises separated lifecycle requests against the in-memory provider', async () => {
  const fake = new FakeLxd('default');
  const driver = createLxdDriver({ project: 'default', canStart: () => true, exec: fake.exec });
  await driver.launch('image', 'pod');
  await driver.restart('pod');
  await driver.pause('pod');
  expect((await driver.get('pod'))?.status).toBe('frozen');
  await driver.forceStop('pod');
  expect((await driver.get('pod'))?.status).toBe('stopped');
});

it('reports an explicit LXD error response before an operation exists', async () => {
  const calls: ExecRequest[] = [];
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: boundaryExec('default', (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 22,
        signal: null,
        stdout:
          'HTTP/1.1 403 Forbidden\r\n\r\n' +
          JSON.stringify({ type: 'error', error: 'permission denied', error_code: 403 }),
        stderr: 'permission denied',
      });
    }),
  });
  await expect(driver.forceStop('pod')).rejects.toMatchObject({
    outcome: 'failed',
    providerDiagnostic: expect.stringContaining('permission denied') as string,
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.command).toBe('curl');
  expect(calls[0]?.args).toContain('PUT');
  expect(calls[0]?.args).not.toContain('--wait');
});

it.each(['create', 'launch'] as const)(
  'classifies an unstructured %s CLI failure as indeterminate',
  async (operation) => {
    const calls: ExecRequest[] = [];
    const driver = createLxdDriver({
      project: 'default',
      canStart: () => true,
      exec: (request) => {
        calls.push(request);
        return Promise.resolve({
          exitCode: 1,
          signal: null,
          stdout: JSON.stringify({
            type: 'error',
            error_code: 403,
            error: 'provider refused secret-token',
          }),
          stderr: 'provider refused secret-token',
        });
      },
    });
    const error: unknown = await driver[operation]('image', 'pod', {
      config: { 'user.token': 'secret-token' },
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      outcome: 'indeterminate',
      name: 'LxdCreateIndeterminateError',
    });
    expect(error).toBeInstanceOf(LxdCreateIndeterminateError);
    expect(Object.getOwnPropertyDescriptor(error, 'outcome')).toMatchObject({
      enumerable: false,
      writable: false,
    });
    expect(String(error)).not.toContain('secret-token');
    expect(String((error as Error).cause)).not.toContain('secret-token');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toContain(operation === 'create' ? 'init' : 'launch');
  },
);

it('does not treat a signalled client as a confirmed refusal', async () => {
  let writes = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: boundaryExec('default', (request) => {
      expect(request.args).toContain('PUT');
      writes++;
      return Promise.resolve({
        exitCode: null,
        signal: 'SIGTERM',
        stdout: JSON.stringify({ type: 'error', error: 'incomplete reply', error_code: 403 }),
        stderr: 'client interrupted',
      });
    }),
  });
  await expect(driver.forceStop('pod')).rejects.toMatchObject({
    outcome: 'indeterminate',
    providerDiagnostic: expect.stringContaining('client interrupted') as string,
  });
  expect(writes).toBe(1);
});

it('does not treat an error envelope containing an operation as a pre-effect refusal', async () => {
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: boundaryExec('default', () =>
      Promise.resolve({
        exitCode: 22,
        signal: null,
        stderr: 'operation failed',
        stdout:
          'HTTP/1.1 500 Internal Server Error\r\n\r\n' +
          JSON.stringify({
            type: 'error',
            error_code: 500,
            error: 'failed after acceptance',
            operation: '/1.0/operations/abc',
          }),
      }),
    ),
  });
  await expect(driver.forceStop('pod')).rejects.toMatchObject({
    outcome: 'indeterminate',
    providerDiagnostic: expect.stringContaining('failed after acceptance') as string,
  });
});

it('reports an accepted operation with a lost wait reply as indeterminate', async () => {
  const calls: ExecRequest[] = [];
  const cause = new Error('wait connection lost');
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: boundaryExec('default', (request) => {
      calls.push(request);
      if (calls.length === 1)
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout:
            'HTTP/1.1 202 Accepted\r\n\r\n' +
            JSON.stringify({ type: 'async', operation: '/1.0/operations/abc' }),
          stderr: '',
        });
      return Promise.reject(cause);
    }),
  });
  await expect(driver.forceStop('pod')).rejects.toMatchObject({ outcome: 'indeterminate', cause });
  expect(calls).toHaveLength(2);
  expect(calls[1]?.args?.some((arg) => arg.includes('/operations/abc/wait'))).toBe(true);
});

it('waits on a project-qualified operation returned by the server', async () => {
  const calls: ExecRequest[] = [];
  const driver = createLxdDriver({
    project: 'scope',
    canStart: () => true,
    exec: boundaryExec('scope', (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout:
          calls.length === 1
            ? 'HTTP/1.1 202 Accepted\r\n\r\n' +
              JSON.stringify({ type: 'async', operation: '/1.0/operations/abc?project=scope' })
            : 'HTTP/1.1 200 OK\r\n\r\n' +
              JSON.stringify({ type: 'sync', metadata: { status_code: 200 } }),
      });
    }),
  });
  await driver.forceStop('pod');
  expect(
    calls[1]?.args?.some((arg) =>
      arg.endsWith('/1.0/operations/abc/wait?project=scope&timeout=45'),
    ),
  ).toBe(true);
});

it('retains an executor rejection that already has an outcome', async () => {
  const { MutationError } = await import('../../src/mutation-error.js');
  const cause = new MutationError('failed', 'other operation');
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: boundaryExec('default', () => Promise.reject(cause)),
  });
  await expect(driver.forceStop('pod')).rejects.toMatchObject({ outcome: 'indeterminate', cause });
  expect(cause.outcome).toBe('failed');
});

it('reports a restart whose accepted operation stops before failing as indeterminate', async () => {
  let stopped = false;
  const calls: ExecRequest[] = [];
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: boundaryExec('default', (request) => {
      calls.push(request);
      if (calls.length === 1) {
        expect(request.stdin).toBe('{"action":"restart"}');
        stopped = true;
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout:
            'HTTP/1.1 202 Accepted\r\n\r\n' +
            JSON.stringify({ type: 'async', operation: '/1.0/operations/restart' }),
          stderr: '',
        });
      }
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout:
          'HTTP/1.1 200 OK\r\n\r\n' +
          JSON.stringify({
            type: 'sync',
            metadata: { status_code: 400, err: 'start failed' },
          }),
        stderr: '',
      });
    }),
  });
  await expect(driver.restart('pod')).rejects.toMatchObject({
    outcome: 'indeterminate',
    providerDiagnostic: expect.stringContaining('start failed') as string,
  });
  expect(stopped).toBe(true);
  expect(calls).toHaveLength(2);
});

it('reports a delete refusal after a successful forced stop as indeterminate', async () => {
  let stopped = false;
  const calls: string[] = [];
  const fake = new FakeLxd('default');
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: (request) => {
      const args = request.args ?? [];
      if (request.command === 'curl' && args.includes('DELETE')) {
        calls.push('delete');
        return Promise.resolve({
          exitCode: 22,
          signal: null,
          stdout:
            'HTTP/1.1 403 Forbidden\r\n\r\n' +
            JSON.stringify({ type: 'error', error_code: 403, error: 'deletion denied' }),
          stderr: 'deletion denied',
        });
      }
      if (request.command === 'curl' && args.includes('PUT')) {
        calls.push('stop');
        stopped = true;
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: 'HTTP/1.1 200 OK\r\n\r\n' + JSON.stringify({ type: 'sync' }),
          stderr: '',
        });
      }
      if (request.command === 'env' && args.at(-1)?.includes('/1.0/instances/')) {
        calls.push('observe');
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({ status: 'Running', ephemeral: false }),
          stderr: '',
        });
      }
      return fake.exec(request);
    },
  });
  await expect(driver.forceRemove('pod')).rejects.toMatchObject({
    outcome: 'indeterminate',
    name: 'LxdForceRemovePartialError',
    cause: { providerDiagnostic: expect.stringContaining('deletion denied') as string },
  });
  expect(stopped).toBe(true);
  expect(calls).toEqual(['observe', 'stop', 'delete']);
});
