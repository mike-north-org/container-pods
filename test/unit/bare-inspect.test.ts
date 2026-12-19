/** Recording-executor tests for independent facts and lifecycle readiness. */
import { expect, it } from 'vitest';
import { inspectBareNode } from '../../src/bare/inspect.js';
import type { Exec, ExecRequest } from '../../src/exec.js';

const ok = (stdout = '') => ({ exitCode: 0, signal: null, stdout, stderr: '' });
const facts = JSON.stringify({
  version: '3.12.0',
  supported: true,
  platform: 'linux',
  exists: true,
  directory: true,
  owner: 5,
  uid: 5,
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
  const create = calls.find((request) => request.args?.includes('create'));
  const remove = calls.find((request) => request.args?.includes('remove'));
  expect(create?.args?.[7]).toBe(remove?.args?.[7]);
});

it('keeps fallback OS when an interpreter path is a symlink loop', async () => {
  const report = await inspectBareNode({
    python: '/loop',
    root: '/root',
    exec: (request) =>
      request.command === '/usr/bin/uname'
        ? Promise.resolve(ok('Darwin\n'))
        : Promise.reject(Object.assign(new Error('loop'), { code: 'ELOOP', syscall: 'spawn' })),
  });
  expect(report.os.value).toBe('darwin');
  expect(report.python.status).toBe('unsupported');
  expect(report.ready.status).toBe('unknown');
});

it('retries facts without an oversized root and does not report the substitute path', async () => {
  const calls: ExecRequest[] = [];
  const root = '/' + 'x'.repeat(1_000_000);
  const report = await inspectBareNode({
    python: '/python',
    root,
    exec: (request) => {
      calls.push(request);
      if (calls.length === 1)
        return Promise.reject(
          Object.assign(new Error('too large'), { code: 'E2BIG', syscall: 'spawn' }),
        );
      return Promise.resolve(
        ok(
          JSON.stringify({
            version: '3.12.0',
            supported: true,
            platform: 'darwin',
            exists: false,
            directory: false,
            owner: null,
            uid: 501,
          }),
        ),
      );
    },
  });
  expect(report.os.value).toBe('darwin');
  expect(report.python.status).toBe('ok');
  expect(report.root.status).toBe('unsupported');
  expect(report.root.value.exists).toBeNull();
  expect(report.ready.status).toBe('unknown');
  expect(calls[1]?.args?.at(-1)).toBe('');
});

it('does not claim readiness on an undefined setup rejection', async () => {
  let count = 0;
  const report = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: () => {
      count++;
      if (count === 1) return Promise.resolve(ok(facts));
      // An executor may reject without a reason.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      return Promise.reject();
    },
  });
  expect(report.ready.status).toBe('unsupported');
  expect(count).toBe(2);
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
        if (request.args?.includes(fail)) return Promise.reject(new Error('lost reply'));
        return Promise.resolve(ok());
      },
    });
    expect(report.ready.status).toBe('unsupported');
    expect(report.ready.value?.message).toContain(report.ready.value?.name);
    expect(report.ready.value?.error).toBe('BareLockError');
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

it('retains the interpreter error and fallback OS when diagnostic stat is denied', async () => {
  const calls: string[] = [];
  const report = await inspectBareNode({
    python: '/missing',
    root: '/root',
    exec: (request) => {
      calls.push(request.command);
      if (request.command === '/usr/bin/uname') return Promise.resolve(ok('Darwin\n'));
      return Promise.reject(
        Object.assign(
          new Error(request.command === '/usr/bin/stat' ? 'stat denied' : 'interpreter missing'),
          { code: request.command === '/usr/bin/stat' ? 'EACCES' : 'ENOENT', syscall: 'spawn' },
        ),
      );
    },
  });
  expect(calls).toEqual(['/missing', '/usr/bin/stat', '/usr/bin/uname']);
  expect(report.python).toMatchObject({ status: 'unsupported', reason: 'interpreter missing' });
  expect(report.os).toEqual({ status: 'ok', value: 'darwin' });
  expect(report.ready.status).toBe('unknown');
});

it('reports a missing interpreter while retaining the fallback OS', async () => {
  const report = await inspectBareNode({
    python: '/missing',
    root: '/root',
    exec: (request) => {
      if (request.command === '/usr/bin/stat')
        return Promise.resolve({ ...ok(), exitCode: 1, stderr: 'No such file or directory' });
      if (request.command === '/usr/bin/uname') return Promise.resolve(ok('Linux\n'));
      return Promise.reject(
        Object.assign(new Error('missing'), { code: 'ENOENT', syscall: 'spawn' }),
      );
    },
  });
  expect(report.python.status).toBe('missing');
  expect(report.os.value).toBe('linux');
  expect(report.root.status).toBe('unknown');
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

it('reports unknown OS when the fallback cannot launch', async () => {
  const report = await inspectBareNode({
    python: '/loop',
    root: '/root',
    exec: (request) =>
      Promise.reject(
        Object.assign(new Error('denied'), {
          code: request.command === '/usr/bin/uname' ? 'EACCES' : 'ELOOP',
          syscall: 'spawn',
        }),
      ),
  });
  expect(report.os.status).toBe('unknown');
  expect(report.python.status).toBe('unsupported');
});

it('preserves transport errors instead of treating them as invalid input', async () => {
  const failure = new Error('disconnected');
  await expect(
    inspectBareNode({ python: '/python', root: '/root', exec: () => Promise.reject(failure) }),
  ).rejects.toBe(failure);
});

it('propagates diagnostic transport failure even when its code resembles a launch error', async () => {
  const failure = Object.assign(new Error('connection denied'), {
    code: 'EACCES',
    syscall: 'connect',
  });
  await expect(
    inspectBareNode({
      python: '/missing',
      root: '/root',
      exec: (request) =>
        request.command === '/python'
          ? Promise.reject(failure)
          : request.command === '/usr/bin/stat'
            ? Promise.reject(failure)
            : Promise.reject(
                Object.assign(new Error('missing'), { code: 'ENOENT', syscall: 'spawn' }),
              ),
    }),
  ).rejects.toBe(failure);
});
