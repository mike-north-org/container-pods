/** Verify that inspection preserves observations and reports requirement failures. */
import { expect, it } from 'vitest';
import { inspectBareNode } from '../../src/bare/inspect.js';
import type { ExecRequest } from '../../src/exec.js';

/** Encode only facts from a node observation, not lifecycle outcomes. */
function facts(report: {
  os: { value: string };
  python: { value: { path: string; version: string | null }; status: string };
  root: {
    value: { path: string; exists: boolean | null; absolute: boolean; directory: boolean | null };
  };
  ownership: { value: { ownerUid: number | null; effectiveUid: number } };
}) {
  return {
    python: report.python.value.path,
    root: report.root.value.path,
    os: report.os.value,
    version: report.python.value.version ?? '3.9.0',
    supported: report.python.status === 'ok',
    exists: report.root.value.exists,
    absolute: report.root.value.absolute,
    directory: report.root.value.directory,
    ownerUid: report.ownership.value.ownerUid,
    effectiveUid: report.ownership.value.effectiveUid,
    device: report.root.value.exists ? 1 : null,
    inode: report.root.value.exists ? 2 : null,
  };
}

it('returns each observation without selecting the interpreter or root', async () => {
  const calls: ExecRequest[] = [];
  const observations = {
    os: { status: 'ok', value: 'darwin' },
    python: { status: 'unsupported', value: { path: '/chosen/python', version: '3.11.4' } },
    root: {
      status: 'ok',
      value: { path: '/chosen/root', exists: true, absolute: true, directory: true, owned: true },
    },
    rename: { status: 'unknown', value: null, reason: 'Lifecycle was not checked' },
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
        stdout: 'bare-inspect-v2:' + JSON.stringify(facts(observations)),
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
    python: { status: 'unsupported', value: { path: '/absent', version: '3.9.0' } },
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
    rename: { status: 'unknown', value: null, reason: 'Lifecycle was not checked' },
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
        stdout: 'bare-inspect-v2:' + JSON.stringify(facts(observations)),
        stderr: '',
      }),
  });
  expect(result).toEqual(observations);
});

it('preserves observed facts when the node gate rejects a version', async () => {
  const node = {
    python: '/python',
    root: '/root',
    os: 'linux',
    version: '3.12.0',
    supported: false,
    exists: true,
    absolute: true,
    directory: true,
    ownerUid: 5,
    effectiveUid: 5,
    device: 1,
    inode: 2,
  };
  const report = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: () =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: 'bare-inspect-v2:' + JSON.stringify(node),
        stderr: '',
      }),
  });
  expect(report.python).toEqual({
    status: 'unsupported',
    value: { path: '/python', version: '3.12.0' },
  });
  expect(report.root.status).toBe('ok');
  expect(report.rename.status).toBe('unknown');
});

it('rejects facts for different operands and inconsistent root evidence', async () => {
  const valid = {
    python: '/python',
    root: '/root',
    os: 'linux',
    version: '3.12.0',
    supported: true,
    exists: true,
    absolute: true,
    directory: true,
    ownerUid: 5,
    effectiveUid: 5,
    device: 1,
    inode: 2,
  };
  for (const facts of [
    { ...valid, python: '/other' },
    { ...valid, root: '/other' },
    { ...valid, exists: false },
  ]) {
    const report = await inspectBareNode({
      python: '/python',
      root: '/root',
      exec: () =>
        Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: 'bare-inspect-v2:' + JSON.stringify(facts),
          stderr: '',
        }),
    });
    expect(report.root.status).toBe('unknown');
    expect(report.rename.status).toBe('unknown');
  }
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
          ? 'bare-inspect-v2:' + JSON.stringify(facts(observations))
          : calls.length === 2
            ? '[1,2,1,3]\n'
            : request.args?.some((arg) => arg.includes('os.listdir(r)'))
              ? '[]'
              : '';
      return Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    },
  });
  expect(report.rename.status).toBe('ok');
  expect(calls.some((call) => call.args?.includes('create'))).toBe(true);
  expect(calls.some((call) => call.args?.includes('remove'))).toBe(true);
  const create = calls.find((call) => call.args?.includes('create'));
  const remove = calls.find((call) => call.args?.includes('remove'));
  expect(create?.args?.[7]).toHaveLength(63);
  expect(remove?.args?.[7]).toBe(create?.args?.[7]);
  expect(
    create?.args?.some((arg) => arg.startsWith('/root/.container-pods-') && arg.endsWith('.image')),
  ).toBe(true);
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
              stdout: 'bare-inspect-v2:' + JSON.stringify(facts(observations)),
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
          ? 'bare-inspect-v2:' + JSON.stringify(facts(observations))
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

it('handles a missing path helper and remote launch failure without treating them as transport errors', async () => {
  const launch = Object.assign(new Error('missing'), { code: 'ENOENT', syscall: 'spawn /python' });
  const missingHelper = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: (request) =>
      Promise.reject(
        request.command === '/usr/bin/stat'
          ? Object.assign(new Error('missing helper'), {
              code: 'ENOENT',
              syscall: 'spawn /usr/bin/stat',
            })
          : launch,
      ),
  });
  expect(missingHelper.python.status).toBe('unknown');
  const remote = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: (request) =>
      Promise.resolve(
        request.command === '/usr/bin/stat'
          ? { exitCode: 1, signal: null, stdout: '', stderr: 'No such file or directory' }
          : { exitCode: 127, signal: null, stdout: '', stderr: 'not found' },
      ),
  });
  expect(remote.python.status).toBe('missing');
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
      const stdout = source.includes('bare-inspect-v2:')
        ? 'bare-inspect-v2:' + JSON.stringify(facts(observations))
        : source.includes('os.mkdir')
          ? '[1,2,1,3]\n'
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
        stdout: 'bare-inspect-v2:' + JSON.stringify(facts(observations)),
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
