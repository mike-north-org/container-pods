/** Verify that inspection preserves observations and reports requirement failures. */
import { expect, it } from 'vitest';
import { inspectBareNode } from '../../src/bare/inspect.js';
import type { ExecRequest } from '../../src/exec.js';

it('returns each observation without selecting the interpreter or root', async () => {
  const calls: ExecRequest[] = [];
  const observations = {
    os: { status: 'ok', value: 'darwin' },
    python: { status: 'unsupported', value: { path: '/chosen/python', version: '3.11.4' } },
    root: {
      status: 'ok',
      value: { path: '/chosen/root', exists: true, absolute: true, directory: true, owned: true },
    },
    rename: { status: 'unknown', value: null, reason: 'Not checked' },
    ownership: { status: 'ok', value: { ownerUid: 501, effectiveUid: 501, owned: true } },
    cleanup: { status: 'ok', value: [] },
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
    cleanup: { status: 'ok', value: [] },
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

it('uses the public lifecycle to create and remove a unique probe pod', async () => {
  const calls: ExecRequest[] = [];
  const observations = {
    os: { status: 'ok', value: 'darwin' },
    python: { status: 'ok', value: { path: '/python', version: '3.12.0' } },
    root: {
      status: 'ok',
      value: { path: '/root', exists: true, absolute: true, directory: true, owned: true },
    },
    ownership: { status: 'ok', value: { ownerUid: 501, effectiveUid: 501, owned: true } },
    rename: { status: 'unknown', value: null, reason: 'Not yet checked' },
    cleanup: { status: 'ok', value: [] },
  };
  const report = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: (request) => {
      calls.push(request);
      const stdout =
        calls.length === 1
          ? 'bare-inspect-v1:' + JSON.stringify(observations)
          : calls.length === 2
            ? '/tmp/' + String(request.args?.[5]) + 'fixture\n'
            : request.args?.some((arg) => arg.includes('os.listdir(r)'))
              ? '[]'
              : '';
      return Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    },
  });
  expect(report.rename.status).toBe('ok');
  expect(calls.some((call) => call.args?.includes('create'))).toBe(true);
  expect(calls.some((call) => call.args?.includes('remove'))).toBe(true);
});

it('propagates a transport failure during temporary image setup', async () => {
  const failure = new Error('transport lost');
  const observations = {
    os: { status: 'ok', value: 'darwin' },
    python: { status: 'ok', value: { path: '/python', version: '3.12.0' } },
    root: {
      status: 'ok',
      value: { path: '/root', exists: true, absolute: true, directory: true, owned: true },
    },
    ownership: { status: 'ok', value: { ownerUid: 501, effectiveUid: 501, owned: true } },
    rename: { status: 'unknown', value: null, reason: 'Not checked' },
    cleanup: { status: 'ok', value: [] },
  };
  let calls = 0;
  await expect(
    inspectBareNode({
      python: '/python',
      root: '/root',
      exec: () => {
        calls++;
        return calls === 1
          ? Promise.resolve({
              exitCode: 0,
              signal: null,
              stdout: 'bare-inspect-v1:' + JSON.stringify(observations),
              stderr: '',
            })
          : Promise.reject(failure);
      },
    }),
  ).rejects.toBe(failure);
});

it('does not claim cleanup succeeded when image creation returns an unusable path', async () => {
  const observations = {
    os: { status: 'ok', value: 'darwin' },
    python: { status: 'ok', value: { path: '/python', version: '3.12.0' } },
    root: {
      status: 'ok',
      value: { path: '/root', exists: true, absolute: true, directory: true, owned: true },
    },
    ownership: { status: 'ok', value: { ownerUid: 501, effectiveUid: 501, owned: true } },
    rename: { status: 'unknown', value: null, reason: 'Not checked' },
    cleanup: { status: 'ok', value: [] },
  };
  let calls = 0;
  const report = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: () => {
      calls++;
      const stdout =
        calls === 1
          ? 'bare-inspect-v1:' + JSON.stringify(observations)
          : calls === 2
            ? 'invalid path\n'
            : '[]';
      return Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    },
  });
  expect(report.cleanup.status).toBe('unknown');
  expect(report.cleanup.reason).toBeTruthy();
});

it('reports an absent interpreter without guessing node filesystem facts', async () => {
  const missing = Object.assign(new Error('not found'), {
    code: 'ENOENT',
    syscall: 'spawn /missing',
  });
  const report = await inspectBareNode({
    python: '/missing',
    root: '/root',
    exec: (request) =>
      request.command === '/usr/bin/stat'
        ? Promise.resolve({
            exitCode: 1,
            signal: null,
            stdout: '',
            stderr: 'No such file or directory',
          })
        : Promise.reject(missing),
  });
  expect(report.python.status).toBe('missing');
  expect(report.root.status).toBe('unknown');
  expect(report.rename.status).toBe('unknown');
  expect(report.root.reason).toBeTruthy();
});

it('reports an interpreter that cannot run the probe as unsupported', async () => {
  const report = await inspectBareNode({
    python: '/bad-python',
    root: '/root',
    exec: (request) =>
      request.command === '/usr/bin/stat'
        ? Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' })
        : Promise.reject(
            Object.assign(new Error('denied'), { code: 'EACCES', syscall: 'spawn /bad-python' }),
          ),
  });
  expect(report.python).toMatchObject({
    status: 'unsupported',
    value: { path: '/bad-python', version: null },
  });
  expect(report.root.status).toBe('unknown');
});

it('reports unavailable observations when the probe terminates without a receipt', async () => {
  const report = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: () => Promise.resolve({ exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '' }),
  });
  expect(report.os).toMatchObject({ status: 'unknown', value: null });
  expect(report.python).toMatchObject({
    status: 'unsupported',
    value: { path: '/python', version: null },
  });
  expect(report.root).toMatchObject({
    status: 'unknown',
    value: { path: '/root', exists: null, absolute: true, directory: null, owned: null },
  });
  expect(report.rename).toMatchObject({ status: 'unknown', value: null });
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
    expect(report.root.status).toBe('unknown');
    expect(report.rename.status).toBe('unknown');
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
    cleanup: { status: 'ok', value: [] },
  } as const;
  const report = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: (request) => {
      const source = request.args?.[4] ?? '';
      const stdout = source.includes('bare-inspect-v1:')
        ? 'bare-inspect-v1:' + JSON.stringify(observations)
        : source.includes('mkdtemp')
          ? '/tmp/' + String(request.args?.[5]) + 'fixture\n'
          : source.includes('os.listdir(r)')
            ? '[]'
            : '';
      return Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    },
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
  for (const rename of [
    { status: ['ok'], value: true },
    { status: 'ok', value: false },
  ]) {
    const malformed = await inspectBareNode({
      python: '/python',
      root: '/root',
      exec: () =>
        Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: 'bare-inspect-v1:' + JSON.stringify({ ...observations, rename }),
          stderr: '',
        }),
    });
    expect(malformed.rename.status).not.toBe('ok');
  }
  const malformedRoot = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: () =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout:
          'bare-inspect-v1:' +
          JSON.stringify({
            ...observations,
            root: { status: 'ok', value: { ...observations.root.value, directory: false } },
          }),
        stderr: '',
      }),
  });
  expect(malformedRoot.root.status).toBe('unknown');

  for (const altered of [
    {
      ...observations,
      python: { ...observations.python, value: { path: '/other-python', version: '3.12.0' } },
    },
    {
      ...observations,
      root: {
        status: 'missing',
        value: { ...observations.root.value, exists: false, directory: false, owned: false },
      },
    },
    { ...observations, rename: { ...observations.rename, reason: 42 } },
  ]) {
    const bad = await inspectBareNode({
      python: '/python',
      root: '/root',
      exec: () =>
        Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: 'bare-inspect-v1:' + JSON.stringify(altered),
          stderr: '',
        }),
    });
    expect(bad.rename.status).not.toBe('ok');
  }
});
