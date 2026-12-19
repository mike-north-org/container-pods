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
    ownership: { status: 'ok', value: { ownerUid: 501, effectiveUid: 501, owned: true } },
    cleanup: { status: 'ok', value: null },
  } as const;
  const result = await inspectBareNode({
    python: '/chosen/python',
    root: '/chosen/root',
    exec: (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: 'bare-inspect-v1:' + JSON.stringify(observations),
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
    ownership: {
      status: 'unsupported',
      value: { ownerUid: null, effectiveUid: 501, owned: false },
    },
    cleanup: { status: 'ok', value: null },
  } as const;
  const result = await inspectBareNode({
    python: '/absent',
    root: '/absent-root',
    exec: () =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: 'bare-inspect-v1:' + JSON.stringify(observations),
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
        stdout: 'bare-inspect-fallback-v1:unsupported\nLinux\nuid:501\nstat:501 directory\n',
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

it('never dispatches invalid path spellings while preserving them in the result', async () => {
  const calls: ExecRequest[] = [];
  const report = await inspectBareNode({
    python: '/bin/python\0bad',
    root: '/tmp/./root',
    exec: (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    },
  });
  expect(calls.flatMap((call) => call.args ?? [])).not.toContain('/bin/python\0bad');
  expect(calls.flatMap((call) => call.args ?? [])).not.toContain('/tmp/./root');
  expect(report.python).toMatchObject({
    status: 'unsupported',
    value: { path: '/bin/python\0bad' },
  });
  expect(report.root).toMatchObject({ status: 'unsupported', value: { path: '/tmp/./root' } });
});

it('does not accept an incomplete or failed executor receipt', async () => {
  for (const result of [
    { exitCode: 0, signal: null, stdout: 'bare-inspect-v1:{"os":null}', stderr: '' },
    { exitCode: 1, signal: null, stdout: 'bare-inspect-v1:{"os":null}', stderr: '' },
    { exitCode: 0, signal: null, stdout: 'bare-inspect-fallback-v1:missing\n', stderr: '' },
  ] as const) {
    const report = await inspectBareNode({
      python: '/python',
      root: '/root',
      exec: () => Promise.resolve(result),
    });
    expect(report.python.status).toBe('unsupported');
    expect(report.root.status).toBe('unsupported');
    expect(report.rename.status).toBe('unsupported');
  }
});

it('treats a foreign owner as an observation rather than a readiness failure', async () => {
  const observations = {
    os: { status: 'ok', value: 'linux' },
    python: { status: 'ok', value: { path: '/python', version: '3.12.0' } },
    root: {
      status: 'ok',
      value: { path: '/root', exists: true, absolute: true, directory: true, owned: false },
    },
    ownership: { status: 'ok', value: { ownerUid: 23, effectiveUid: 42, owned: false } },
    rename: { status: 'ok', value: true },
    cleanup: { status: 'ok', value: null },
  } as const;
  const report = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: () =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: 'bare-inspect-v1:' + JSON.stringify(observations),
        stderr: '',
      }),
  });
  expect(report).toEqual(observations);
  const failed = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: () =>
      Promise.resolve({
        exitCode: 1,
        signal: null,
        stdout: 'bare-inspect-v1:' + JSON.stringify(observations),
        stderr: '',
      }),
  });
  expect(failed.python.status).toBe('unsupported');
});
