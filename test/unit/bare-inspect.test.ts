/** Verify that inspection preserves observations and reports requirement failures. */
import { expect, it } from 'vitest';
import { inspectBareNode } from '../../src/bare/inspect.js';
import type { ExecRequest } from '../../src/exec.js';

it('returns each observation without selecting the interpreter or root', async () => {
  const calls: ExecRequest[] = [];
  const observations = {
    os: { status: 'ok', value: 'darwin' },
    python: { status: 'ok', value: { path: '/chosen/python', version: '3.12.4' } },
    root: {
      status: 'ok',
      value: { path: '/chosen/root', exists: true, absolute: true, directory: true, owned: true },
    },
    rename: { status: 'ok', value: true },
  } as const;
  const result = await inspectBareNode({
    python: '/chosen/python',
    root: '/chosen/root',
    exec: (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify(observations),
        stderr: '',
      });
    },
  });
  expect(result).toEqual(observations);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.args).toContain('/chosen/python');
  expect(calls[0]?.args).toContain('/chosen/root');
});

it('preserves missing and unsupported observations', async () => {
  const observations = {
    os: { status: 'unsupported', value: 'other' },
    python: { status: 'missing', value: { path: '/absent', version: null } },
    root: {
      status: 'missing',
      value: {
        path: '/absent-root',
        exists: false,
        absolute: true,
        directory: false,
        owned: false,
      },
    },
    rename: { status: 'unsupported', value: null },
  } as const;
  const result = await inspectBareNode({
    python: '/absent',
    root: '/absent-root',
    exec: () =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify(observations),
        stderr: '',
      }),
  });
  expect(result).toEqual(observations);
});

it('propagates executor transport failures', async () => {
  const failure = new Error('transport disconnected');
  await expect(
    inspectBareNode({
      python: '/python',
      root: '/root',
      exec: () => Promise.reject(failure),
    }),
  ).rejects.toBe(failure);
});

it('reports an interpreter that cannot run the probe as unsupported', async () => {
  const report = await inspectBareNode({
    python: '/bad-python',
    root: '/root',
    exec: () =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: 'unsupported\nLinux\nexists\ndirectory\nowned\n',
        stderr: '',
      }),
  });
  expect(report.python).toEqual({
    status: 'unsupported',
    value: { path: '/bad-python', version: null },
  });
  expect(report.root.status).toBe('ok');
});

it('reports unavailable observations when the probe terminates without a receipt', async () => {
  const report = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: () => Promise.resolve({ exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '' }),
  });
  expect(report.os).toEqual({ status: 'unsupported', value: null });
  expect(report.python).toEqual({
    status: 'unsupported',
    value: { path: '/python', version: null },
  });
  expect(report.root).toEqual({
    status: 'unsupported',
    value: { path: '/root', exists: null, absolute: true, directory: null, owned: null },
  });
  expect(report.rename).toEqual({ status: 'unsupported', value: null });
});
