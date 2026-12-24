/** Recording-executor tests for independent facts and lifecycle readiness. */
import { expect, it } from 'vitest';
import { inspectBareNode } from '../../src/bare/inspect.js';
import { createBareLinuxDriver } from '../../src/bare-driver.js';
import type { Exec, ExecRequest } from '../../src/exec.js';

const ok = (stdout = '') => ({ exitCode: 0, signal: null, stdout, stderr: '' });

it('separates readiness provider output from fixed wording', async () => {
  let calls = 0;
  const report = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: () =>
      Promise.resolve(
        ++calls === 1 ? ok(facts) : { ...ok(), exitCode: 1, stderr: 'provider-sentinel-42' },
      ),
  });
  expect(report.ready.status).toBe('unsupported');
  expect(report.ready.value?.message).not.toContain('provider-sentinel-42');
  expect(report.ready.value?.providerDiagnostic).toBe('provider-sentinel-42');
});
const facts = JSON.stringify({
  version: '3.12.0',
  supported: true,
  platform: 'linux',
  exists: true,
  directory: true,
  owner: 5,
  uid: 5,
});

it('propagates executor rejections unchanged at every command boundary', async () => {
  for (const step of [0, 1, 2, 3, 4]) {
    const failure = Object.assign(new Error('executor failed'), {
      code: step % 2 ? 'EAGAIN' : 'ENOENT',
      syscall: 'spawn /adapter',
    });
    let call = 0;
    await expect(
      inspectBareNode({
        python: '/python',
        root: '/root',
        exec: () => {
          const current = call++;
          return current === step
            ? Promise.reject(failure)
            : Promise.resolve(ok(current === 0 ? facts : ''));
        },
      }),
    ).rejects.toBe(failure);
  }
  const failure = Object.assign(new Error('fallback transport'), { code: 'EAGAIN' });
  let calls = 0;
  await expect(
    inspectBareNode({
      python: '/missing',
      root: '/root',
      exec: () =>
        ++calls === 1 ? Promise.resolve({ ...ok(), exitCode: 127 }) : Promise.reject(failure),
    }),
  ).rejects.toBe(failure);
  let count = 0;
  await expect(
    inspectBareNode({
      python: '/python',
      root: '/root',
      exec: () => {
        if (count++ === 0) return Promise.resolve(ok(facts));
        // Rejections need not carry an Error or even a value.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        return Promise.reject();
      },
    }),
  ).rejects.toBeUndefined();
  let driverCalls = 0;
  await expect(
    inspectBareNode({
      python: '/python',
      root: '/root',
      exec: () => {
        const current = driverCalls++;
        if (current === 2) {
          // The driver must preserve even a valueless executor rejection.
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          return Promise.reject();
        }
        return Promise.resolve(ok(current === 0 ? facts : ''));
      },
    }),
  ).rejects.toBeUndefined();
});

it('preserves the first lifecycle rejection when cleanup also rejects', async () => {
  for (const operation of ['create', 'remove']) {
    const first = new Error('lost lifecycle reply');
    const second = new Error('cleanup disconnected');
    let cleanupAttempted = false;
    const exec: Exec = (request) => {
      if (request.command === '/bin/sh') return Promise.resolve(ok(facts));
      if (request.args?.includes(operation)) return Promise.reject(first);
      if (request.args?.[4] === 'import os, sys; os.rmdir(sys.argv[1])') {
        cleanupAttempted = true;
        return Promise.reject(second);
      }
      return Promise.resolve(ok());
    };
    await expect(inspectBareNode({ exec, python: '/python', root: '/root' })).rejects.toBe(first);
    expect(cleanupAttempted).toBe(true);
  }
});

it('preserves synchronous executor throws from create and remove', async () => {
  for (const operation of ['create', 'remove']) {
    const failure = new Error('synchronous transport failure');
    const exec: Exec = (request) => {
      if (request.command === '/bin/sh') return Promise.resolve(ok(facts));
      if (request.args?.includes(operation)) throw failure;
      return Promise.resolve(ok());
    };
    await expect(inspectBareNode({ exec, python: '/python', root: '/root' })).rejects.toBe(failure);
  }
});

it('wraps synchronous lifecycle executor throws at the mutation boundary', async () => {
  const cause = new Error('adapter unavailable');
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/root',
    startFence: () => true,
    exec: () => {
      throw cause;
    },
  });
  await expect(driver.create('/image', 'work')).rejects.toMatchObject({
    name: 'MutationError',
    outcome: 'indeterminate',
    cause,
  });
  await expect(driver.remove('work')).rejects.toMatchObject({
    name: 'MutationError',
    outcome: 'indeterminate',
    cause,
  });
});

it('reports shell 126 and 127, and keeps silent termination details', async () => {
  const missing = await inspectBareNode({
    python: '/absent',
    root: '/root',
    exec: (request) =>
      Promise.resolve(
        request.command === '/usr/bin/uname' ? ok('Linux\n') : { ...ok(), exitCode: 127 },
      ),
  });
  expect(missing.python.status).toBe('missing');
  const extra = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: (request) =>
      Promise.resolve(
        request.command === '/usr/bin/uname'
          ? ok('Linux\n')
          : {
              ...ok(),
              exitCode: 1,
              stderr: 'container-pods:interpreter-missing\n\ninterpreter exited with status 127\n',
            },
      ),
  });
  expect(extra.python.status).toBe('unsupported');
  for (const item of [
    {
      exitCode: 127,
      signal: null,
      status: 'missing',
      reason: 'no entry visible at /python to the executing user',
    },
    { exitCode: 126, signal: null, status: 'unsupported', reason: 'exited with code 126' },
    { exitCode: 42, signal: null, status: 'unsupported', reason: 'exited with code 42' },
    {
      exitCode: null,
      signal: 'SIGTERM',
      status: 'unsupported',
      reason: 'terminated by signal SIGTERM',
    },
  ] as const) {
    const report = await inspectBareNode({
      python: '/python',
      root: '/root',
      exec: (request) =>
        Promise.resolve(
          request.command === '/usr/bin/uname'
            ? ok('Linux\n')
            : { exitCode: item.exitCode, signal: item.signal, stdout: '', stderr: '' },
        ),
    });
    expect(report.python).toMatchObject({ status: item.status, reason: item.reason });
  }
  for (const outcome of [
    { exitCode: 42, signal: null, reason: 'exited with code 42' },
    { exitCode: null, signal: 'SIGTERM', reason: 'terminated by signal SIGTERM' },
  ] as const) {
    const report = await inspectBareNode({
      python: '/python',
      root: '/root',
      exec: (request) =>
        Promise.resolve(
          request.command === '/usr/bin/uname'
            ? { ...ok(), exitCode: outcome.exitCode, signal: outcome.signal }
            : { ...ok(), exitCode: 127 },
        ),
    });
    expect(report.os).toMatchObject({ status: 'unsupported', reason: outcome.reason });
  }
});

it('uses interpreter platform and the public lifecycle without invoking uname', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    if (request.command === '/usr/bin/uname')
      return Promise.reject(
        Object.assign(new Error('denied'), { code: 'EACCES', syscall: 'spawn' }),
      );
    return Promise.resolve(ok(calls.length === 1 ? facts : ''));
  };
  const report = await inspectBareNode({ exec, python: '/python', root: '/root' });
  expect(report.os).toEqual({ status: 'ok', value: 'linux' });
  expect(report.ready.status).toBe('ok');
  expect(calls.some((request) => request.command === '/usr/bin/uname')).toBe(false);
  expect(calls[0]?.command).toBe('/bin/sh');
  expect(calls[0]?.args?.[2]).toBe('/python');
  expect(calls[0]?.args?.[4]).toBe('/root');
  const create = calls.find((request) => request.args?.includes('create'));
  const remove = calls.find((request) => request.args?.includes('remove'));
  expect(create?.args?.[7]).toBe(remove?.args?.[7]);
});

it('does not retry an uncertain removal or remove after a failed create', async () => {
  for (const fail of ['create', 'remove']) {
    const calls: ExecRequest[] = [];
    const report = await inspectBareNode({
      python: '/python',
      root: '/root',
      exec: (request) => {
        calls.push(request);
        if (calls.length === 1) return Promise.resolve(ok(facts));
        if (request.args?.includes(fail))
          return Promise.resolve({ ...ok('lock-error\n'), exitCode: 1 });
        return Promise.resolve(ok());
      },
    });
    expect(report.ready.status).toBe('unsupported');
    expect(report.ready.value?.message).toContain(report.ready.value?.name);
    expect(report.ready.value?.error).toBe('BareLockError');
    const name = report.ready.value?.name;
    if (!name) throw new Error('Missing probe name');
    expect(report.ready.value.message).toBe(`Bare readiness failed: ${name}`);
    expect(report.ready.value.providerDiagnostic).toBe('lock-error');
    const setup = calls.find(
      (request) => request.args?.[4] === 'import os, sys; os.mkdir(sys.argv[1], 0o700)',
    );
    const cleanup = calls.find(
      (request) => request.args?.[4] === 'import os, sys; os.rmdir(sys.argv[1])',
    );
    expect(cleanup?.args?.[5]).toBe(setup?.args?.[5]);
    expect(cleanup?.args?.[5]).toBeTruthy();
    expect(calls.filter((request) => request.args?.includes('remove'))).toHaveLength(
      fail === 'create' ? 0 : 1,
    );
  }
});

it('keeps old interpreter and missing root observations without a lifecycle', async () => {
  const calls: ExecRequest[] = [];
  const report = await inspectBareNode({
    python: '/python',
    root: '/missing',
    exec: (request) => {
      calls.push(request);
      return Promise.resolve(
        ok(
          JSON.stringify({
            version: '3.11.9',
            supported: false,
            platform: 'linux',
            exists: false,
            directory: false,
            owner: null,
            uid: 501,
          }),
        ),
      );
    },
  });
  expect(report.python.status).toBe('unsupported');
  expect(report.root.status).toBe('missing');
  expect(report.ready.status).toBe('unknown');
  expect(calls).toHaveLength(1);
});

it('preserves transport errors instead of treating them as invalid input', async () => {
  const failure = new Error('disconnected');
  await expect(
    inspectBareNode({ python: '/python', root: '/root', exec: () => Promise.reject(failure) }),
  ).rejects.toBe(failure);
});
