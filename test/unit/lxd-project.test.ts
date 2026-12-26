import { expect, it, vi } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { lxdHttpFixture } from '../support/lxd-http-fixture.js';
import { LxdOperationDeadlineError } from '../../src/lxd/deadline.js';
import { markLibraryError } from '../../src/error-ownership.js';

it('preserves a frozen foreign deadline rejected by a mutation executor', async () => {
  const foreign = Object.freeze(
    markLibraryError(new LxdOperationDeadlineError('inner', 'not-applied')),
  );
  const driver = createLxdDriver({
    project: 'p',
    canStart: () => true,
    exec: () => Promise.reject(foreign),
  });
  const error = await driver.import('/tmp/archive', 'pod', 'pool').catch((value: unknown) => value);
  expect(error).toMatchObject({ outcome: 'indeterminate', cause: foreign });
  expect(foreign.outcome).toBe('not-applied');
});

it('does not interrupt a guest command at the daemon deadline', async () => {
  vi.useFakeTimers();
  try {
    let signal: AbortSignal | undefined;
    const driver = createLxdDriver({
      exec: () => new Promise(() => {}),
      streamingExec: (request) => {
        signal = request.signal;
        return new Promise(() => {});
      },
      project: 'p',
      canStart: () => true,
      operationTimeoutMs: 100,
    });
    const result = driver.execStream('pod', ['true'], {}, () => {});
    await vi.advanceTimersByTimeAsync(100);
    expect(await Promise.race([result, Promise.resolve('pending')])).toBe('pending');
    expect(signal?.aborted ?? false).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('invokes an unbounded streaming executor with its options receiver', async () => {
  const options = {
    project: 'p',
    canStart: () => true,
    exec: () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
    delegate: () => Promise.resolve({ exitCode: 0, signal: null }),
    streamingExec() {
      return this.delegate();
    },
  };
  await expect(createLxdDriver(options).execStream('pod', ['true'], {}, () => {})).resolves.toEqual(
    { exitCode: 0, signal: null },
  );
});

it('reports expiry instead of hiding a stalled pending-operation read', async () => {
  vi.useFakeTimers();
  try {
    const exec: Exec = () => new Promise(() => {});
    const driver = createLxdDriver({
      exec,
      project: 'p',
      canStart: () => true,
      operationTimeoutMs: 100,
    });
    const result = driver.pendingOperations('pod').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    const error = (await result) as Error & { outcome: string };
    expect(error.message).toContain('timed out');
    expect(error.outcome).toBe('not-applied');
  } finally {
    vi.useRealTimers();
  }
});

it('bounds a dispatched HTTP write even when its executor ignores abort', async () => {
  vi.useFakeTimers();
  try {
    const base: Exec = (request) =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: request.args?.includes('PUT') ? '{"type":"sync"}' : '{"status":"Frozen"}',
      });
    const fixture = lxdHttpFixture(base, 'p');
    let signal: AbortSignal | undefined;
    const exec: Exec = (request) => {
      if (request.command === 'curl' && request.args?.includes('PUT')) {
        signal = request.signal;
        return new Promise(() => {});
      }
      return fixture(request);
    };
    const driver = createLxdDriver({
      exec,
      project: 'p',
      canStart: () => true,
      operationTimeoutMs: 100,
    });
    const result = driver.resume('ctr-1').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    expect(await Promise.race([result, Promise.resolve('pending')])).toMatchObject({
      outcome: 'indeterminate',
    });
    const error = (await result) as { outcome: string };
    expect(Reflect.set(error, 'outcome', 'not-applied')).toBe(false);
    expect(error.outcome).toBe('indeterminate');
    expect(Reflect.set(error, 'partial', {})).toBe(false);
    expect(Object.getOwnPropertyDescriptor(error, 'partial')?.configurable).toBe(false);
    expect(signal?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['import', 'export'] as const)('bounds a stalled CLI %s', async (operation) => {
  vi.useFakeTimers();
  try {
    let signal: AbortSignal | undefined;
    const exec: Exec = (request) => {
      signal = request.signal;
      return new Promise(() => {});
    };
    const driver = createLxdDriver({
      exec,
      project: 'p',
      canStart: () => true,
      operationTimeoutMs: 100,
    });
    const call =
      operation === 'import'
        ? driver.import('/tmp/archive', 'pod', 'pool')
        : driver.export('pod', '/tmp/archive');
    const result = call.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    expect(await Promise.race([result, Promise.resolve('pending')])).toMatchObject({
      outcome: 'indeterminate',
    });
    expect(signal?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('preserves a terminal daemon failure observed just before expiry', async () => {
  vi.useFakeTimers();
  try {
    const base: Exec = (request) =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: request.args?.includes('PUT') ? '{"type":"sync"}' : '{"status":"Frozen"}',
      });
    const fixture = lxdHttpFixture(base, 'p', true);
    const exec: Exec = (request) =>
      request.args?.at(-1)?.includes('/operations/fixture/wait?')
        ? new Promise((resolve) => {
            setTimeout(() => {
              resolve({
                exitCode: 0,
                signal: null,
                stderr: '',
                stdout:
                  'HTTP/1.1 200 OK\r\n\r\n{"metadata":{"status_code":400,"err":"daemon detail"}}',
              });
            }, 99);
          })
        : fixture(request);
    const driver = createLxdDriver({
      exec,
      project: 'p',
      canStart: () => true,
      operationTimeoutMs: 100,
    });
    const result = driver.resume('ctr-1').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(99);
    const error = (await result) as Error & { outcome: string; providerDiagnostic: string };
    expect(error.constructor.name).toBe('LxdCompletedOperationError');
    expect(error.outcome).toBe('indeterminate');
    expect(error.providerDiagnostic).toBe('daemon detail');
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])(
  'bounds a qualified-image launch with explicit connection %s',
  async (explicit) => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const exec: Exec = (request) => {
        signal = request.signal;
        return new Promise(() => {});
      };
      const driver = createLxdDriver({
        exec,
        project: 'p',
        canStart: () => true,
        operationTimeoutMs: 100,
        ...(explicit
          ? {
              connection: {
                remote: 'node',
                endpoint: { kind: 'unix' as const, socketPath: '/run/lxd/socket' },
              },
            }
          : {}),
      });
      const result = driver.launch('images:alpine', 'pod').catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(100);
      expect(await Promise.race([result, Promise.resolve('pending')])).toMatchObject({
        outcome: 'indeterminate',
      });
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  },
);

it('settles at the deadline even when a poll ignores abort', async () => {
  vi.useFakeTimers();
  try {
    const base: Exec = (request) =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: request.args?.includes('PUT') ? '{"type":"sync"}' : '{"status":"Frozen"}',
      });
    const fixture = lxdHttpFixture(base, 'p', true);
    let signal: AbortSignal | undefined;
    const exec: Exec = (request) => {
      if (request.args?.at(-1)?.includes('/operations/fixture/wait?')) {
        signal = request.signal;
        return new Promise(() => {});
      }
      return fixture(request);
    };
    const driver = createLxdDriver({
      exec,
      project: 'p',
      canStart: () => true,
      operationTimeoutMs: 100,
    });
    const result = driver.resume('ctr-1').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    expect(await Promise.race([result, Promise.resolve('pending')])).toMatchObject({
      outcome: 'indeterminate',
    });
    expect(signal?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('rejects a timeout supplied to the ambient driver', () => {
  const options = {
    exec: () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
    connection: { kind: 'ambient-cli' as const },
    canStart: () => true,
    operationTimeoutMs: 100,
  };
  expect(() =>
    createLxdDriver(options as unknown as Parameters<typeof createLxdDriver>[0]),
  ).toThrow(TypeError);
});

it('preserves deadline wording when the pending executor rejects on abort', async () => {
  vi.useFakeTimers();
  try {
    const base: Exec = (request) =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: request.args?.includes('PUT') ? '{"type":"sync"}' : '{"status":"Frozen"}',
      });
    const fixture = lxdHttpFixture(base, 'p', true);
    const exec: Exec = (request) =>
      request.args?.at(-1)?.includes('/operations/fixture/wait?')
        ? new Promise((_resolve, reject) =>
            request.signal?.addEventListener(
              'abort',
              () => {
                const reason: unknown = request.signal?.reason;
                reject(reason instanceof Error ? reason : new Error('Aborted'));
              },
              { once: true },
            ),
          )
        : fixture(request);
    const driver = createLxdDriver({
      exec,
      project: 'p',
      canStart: () => true,
      operationTimeoutMs: 100,
    });
    const result = expect(driver.resume('ctr-1')).rejects.toMatchObject({
      outcome: 'indeterminate',
      message: 'LXD resume observation timed out',
    });
    await vi.advanceTimersByTimeAsync(1000);
    await result;
  } finally {
    vi.useRealTimers();
  }
});

it('reports a pending resume as indeterminate when observation expires', async () => {
  vi.useFakeTimers();
  try {
    const requests: ExecRequest[] = [];
    const exec: Exec = (request) => {
      requests.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: request.args?.includes('PUT') ? '{"type":"sync"}' : '{"status":"Frozen"}',
        stderr: '',
      });
    };
    const fixture = lxdHttpFixture(exec, 'p', true);
    const transport: ExecRequest[] = [];
    const driver = createLxdDriver({
      exec: (request) => {
        transport.push(request);
        return fixture(request);
      },
      project: 'p',
      canStart: () => true,
      operationTimeoutMs: 100,
    });
    const result = expect(driver.resume('ctr-1')).rejects.toMatchObject({
      outcome: 'indeterminate',
      message: 'LXD resume observation timed out',
    });
    await vi.advanceTimersByTimeAsync(1000);
    await result;
    expect(requests.filter((request) => request.args?.includes('PUT'))).toHaveLength(1);
    expect(transport.filter((request) => request.args?.includes('PUT'))).toHaveLength(1);
    expect(transport.some((request) => request.args?.includes('DELETE'))).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it.each([0, -1, NaN, Infinity, -Infinity])('rejects invalid operation timeout %s', (timeout) => {
  const options = {
    exec: () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
    project: 'p',
    canStart: () => true,
    operationTimeoutMs: timeout,
  };
  expect(() => createLxdDriver(options)).toThrow(TypeError);
});

it('captures the validated project rather than reading mutable options later', async () => {
  const calls: ExecRequest[] = [];
  const options = {
    project: 'first',
    canStart: () => true,
    exec: (request: ExecRequest) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '[]', stderr: '' });
    },
  };
  const driver = createLxdDriver(options);
  options.project = 'second';
  await driver.list();
  expect(calls[0]?.args).toContain('first');
  expect(calls[0]?.args).not.toContain('second');
});

it('targets the selected project for state reads and unfreeze', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: request.args?.includes('list')
        ? '[]'
        : request.args?.includes('PUT')
          ? '{"type":"sync"}'
          : '{"status":"Frozen"}',
      stderr: '',
    });
  };
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'project-a'),
    project: 'project-a',
    canStart: () => true,
  });
  await driver.resume('ctr-1');
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    expect(call.args).not.toContain('--project');
    expect(call.args).toContain('/1.0/instances/ctr-1/state?project=project-a');
  }
});

it('unfreezes only the selected project when names coincide', async () => {
  const states: Record<string, string> = { default: 'Frozen', 'project-a': 'Frozen' };
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    if (args.includes('list'))
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '[]', stderr: '' });
    const path = args.at(-1) ?? '';
    const selected = new URL(path, 'http://localhost').searchParams.get('project') ?? 'default';
    if (args.includes('--project')) throw new Error('Query rejects --project');
    if (args.includes('PUT')) states[selected] = 'Running';
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(
        args.includes('PUT') ? { type: 'sync' } : { status: states[selected] },
      ),
      stderr: '',
    });
  };
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'project-a'),
    project: 'project-a',
    canStart: () => true,
  });
  await driver.resume('ctr-1');
  expect(states).toEqual({ default: 'Frozen', 'project-a': 'Running' });
});

it('reads resource counters from the selected project', async () => {
  const exec: Exec = (request) => {
    const path = request.args?.at(-1) ?? '';
    const project = new URL(path, 'http://localhost').searchParams.get('project') ?? 'default';
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({
        status: 'Running',
        cpu: { usage: project === 'project-a' ? 7 : 99 },
      }),
      stderr: '',
    });
  };
  const driver = createLxdDriver({ exec, project: 'project-a', canStart: () => true });
  expect(await driver.samples('ctr-1')).toEqual({ cpuNanoseconds: 7n });
});
