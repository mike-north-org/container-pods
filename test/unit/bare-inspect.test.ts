/** Contract tests for bare readiness observations using recorded node commands. */
import { expect, it } from 'vitest';
import { inspectBareNode } from '../../src/bare/inspect.js';
import type { Exec, ExecRequest } from '../../src/exec.js';

const success = (stdout = '') => ({ exitCode: 0, signal: null, stdout, stderr: '' });

it('reports observations and uses the driver create and remove lifecycle', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    if (request.command === '/usr/bin/uname') return Promise.resolve(success('Darwin\n'));
    if (calls.length === 2)
      return Promise.resolve(
        success(
          JSON.stringify({
            version: '3.12.1',
            platform: 'darwin',
            supported: true,
            exists: true,
            directory: true,
            owner: 501,
            uid: 501,
          }),
        ),
      );
    return Promise.resolve(success());
  };
  const report = await inspectBareNode({ exec, python: '/python', root: '/root' });
  expect(report.os).toEqual({ status: 'ok', value: 'darwin' });
  expect(report.python).toMatchObject({
    status: 'ok',
    value: { path: '/python', version: '3.12.1' },
  });
  expect(report.root).toMatchObject({
    status: 'ok',
    value: { exists: true, directory: true, owner: 501, uid: 501 },
  });
  expect(report.ready.status).toBe('ok');
  const create = calls.find((request) => request.args?.includes('create'));
  const remove = calls.find((request) => request.args?.includes('remove'));
  expect(create?.args?.[7]).toBe(remove?.args?.[7]);
  expect(create?.args?.[7]).toMatch(/^inspect-/);
});

it('reports an absent interpreter and retains independently observed OS', async () => {
  const exec: Exec = (request) => {
    if (request.command === '/usr/bin/uname') return Promise.resolve(success('Linux\n'));
    if (request.command === '/usr/bin/stat')
      return Promise.resolve({ ...success(), exitCode: 1, stderr: 'No such file or directory' });
    return Promise.reject(
      Object.assign(new Error('missing'), { code: 'ENOENT', syscall: 'spawn /missing' }),
    );
  };
  const report = await inspectBareNode({ exec, python: '/missing', root: '/root' });
  expect(report.os).toEqual({ status: 'ok', value: 'linux' });
  expect(report.python.status).toBe('missing');
  expect(report.root.status).toBe('unknown');
  expect(report.ready.status).toBe('unknown');
});

it('reports old Python and a missing root without running the lifecycle', async () => {
  const calls: ExecRequest[] = [];
  const report = await inspectBareNode({
    python: '/python',
    root: '/absent',
    exec: (request) => {
      calls.push(request);
      return Promise.resolve(
        success(
          request.command === '/usr/bin/uname'
            ? 'Linux\n'
            : JSON.stringify({
                version: '3.11.9',
                platform: 'linux',
                supported: false,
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
  expect(calls).toHaveLength(2);
});

it('reports a lifecycle failure with the probe name and still removes the image', async () => {
  const calls: ExecRequest[] = [];
  const report = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: (request) => {
      calls.push(request);
      if (request.command === '/usr/bin/uname') return Promise.resolve(success('Linux\n'));
      if (calls.length === 2)
        return Promise.resolve(
          success(
            JSON.stringify({
              version: '3.12.0',
              platform: 'linux',
              supported: true,
              exists: true,
              directory: true,
              owner: 5,
              uid: 5,
            }),
          ),
        );
      if (request.args?.includes('create'))
        return Promise.resolve({ ...success(), exitCode: 1, stderr: 'creation denied' });
      return Promise.resolve(success());
    },
  });
  expect(report.ready.status).toBe('unsupported');
  expect(report.ready.value?.name).toMatch(/^inspect-/);
  expect(report.ready.value?.message).toContain('creation denied');
  expect(calls.some((request) => request.args?.includes('remove'))).toBe(false);
  expect(calls.at(-1)?.args?.[4]).toContain('os.rmdir');
});

it('reports unsupported when the interpreter does not return valid facts', async () => {
  const report = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: (request) =>
      Promise.resolve(success(request.command === '/usr/bin/uname' ? 'Linux\n' : 'not json')),
  });
  expect(report.python.status).toBe('unsupported');
  expect(report.root.status).toBe('unknown');
  expect(report.ready.status).toBe('unknown');
});

it('keeps interpreter facts when the OS command is missing', async () => {
  const report = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: (request) =>
      request.command === '/usr/bin/uname'
        ? Promise.reject(Object.assign(new Error('not found'), { code: 'ENOENT' }))
        : Promise.resolve(
            success(
              JSON.stringify({
                version: '3.11.0',
                platform: 'linux',
                supported: false,
                exists: true,
                directory: true,
                owner: 5,
                uid: 5,
              }),
            ),
          ),
  });
  expect(report.os).toEqual({ status: 'ok', value: 'linux' });
  expect(report.python.status).toBe('unsupported');
  expect(report.root.status).toBe('ok');
});

it('reports unsupported OS and a non-absolute root without running the lifecycle', async () => {
  const calls: ExecRequest[] = [];
  const report = await inspectBareNode({
    python: '/python',
    root: 'relative',
    exec: (request) => {
      calls.push(request);
      return Promise.resolve(
        success(
          request.command === '/usr/bin/uname'
            ? 'OtherOS\n'
            : JSON.stringify({
                version: '3.12.0',
                platform: 'otheros',
                supported: true,
                exists: false,
                directory: false,
                owner: null,
                uid: 1,
              }),
        ),
      );
    },
  });
  expect(report.os).toEqual({ status: 'unsupported', value: 'otheros' });
  expect(report.root.status).toBe('unsupported');
  expect(report.ready.status).toBe('unknown');
  expect(calls).toHaveLength(2);
});

it('does not report ready when image setup rejects without a reason', async () => {
  let calls = 0;
  const report = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: (request) => {
      calls++;
      if (calls === 1) return Promise.resolve(success('Linux\n'));
      if (calls === 2)
        return Promise.resolve(
          success(
            JSON.stringify({
              version: '3.12.0',
              supported: true,
              platform: 'linux',
              exists: true,
              directory: true,
              owner: 5,
              uid: 5,
            }),
          ),
        );
      expect(request.args?.includes('create')).not.toBe(true);
      // An executor can reject without a reason; readiness must still fail.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      return Promise.reject();
    },
  });
  expect(report.ready.status).toBe('unsupported');
  expect(calls).toBe(3);
});

it('retains OS and reports an overlong interpreter pathname as unsupported', async () => {
  const report = await inspectBareNode({
    python: '/' + 'x'.repeat(300),
    root: '/root',
    exec: (request) => {
      if (request.command.endsWith('/uname')) return Promise.resolve(success('Darwin\n'));
      return Promise.reject(
        Object.assign(new Error('path too long'), { code: 'ENAMETOOLONG', syscall: 'spawn' }),
      );
    },
  });
  expect(report.os).toEqual({ status: 'ok', value: 'darwin' });
  expect(report.python.status).toBe('unsupported');
  expect(report.root.status).toBe('unknown');
  expect(report.ready.status).toBe('unknown');
});

it('does not attribute the empty substitute path observations to an invalid root', async () => {
  const report = await inspectBareNode({
    python: '/python',
    root: '/exists/.',
    exec: (request) =>
      Promise.resolve(
        success(
          request.command.endsWith('/uname')
            ? 'Darwin\n'
            : JSON.stringify({
                version: '3.12.0',
                supported: true,
                platform: 'darwin',
                exists: false,
                directory: false,
                owner: null,
                uid: 501,
              }),
        ),
      ),
  });
  expect(report.root.status).toBe('unsupported');
  expect(report.root.value.exists).toBeNull();
  expect(report.root.value.directory).toBeNull();
  expect(report.ready.status).toBe('unknown');
});

it('reports an uncertain remove without retrying an operation that may still be in flight', async () => {
  let count = 0;
  const report = await inspectBareNode({
    python: '/python',
    root: '/root',
    exec: (request) => {
      if (request.command === '/usr/bin/uname') return Promise.resolve(success('Darwin\n'));
      if (request.args?.[4]?.includes('import json, os, stat, sys'))
        return Promise.resolve(
          success(
            JSON.stringify({
              version: '3.12.0',
              supported: true,
              platform: 'darwin',
              exists: true,
              directory: true,
              owner: 5,
              uid: 5,
            }),
          ),
        );
      if (request.args?.includes('remove')) {
        count++;
        return Promise.reject(new Error('connection lost'));
      }
      return Promise.resolve(success());
    },
  });
  expect(count).toBe(1);
  expect(report.ready.status).toBe('unsupported');
  expect(report.ready.value?.error).toBe('BareLockError');
  expect(report.ready.value?.message).toContain(report.ready.value?.name);
});
