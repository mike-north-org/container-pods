/** A failed or malformed API read must never serve as evidence of an empty daemon. */
import { expect, it } from 'vitest';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { readBootstrapApi } from '../../src/lxd/bootstrap-api.js';

it('reads through the fixed local snap socket', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({ type: 'sync', status_code: 200, metadata: [] }),
      stderr: '',
    });
  };
  expect(await readBootstrapApi(exec, '/1.0/storage-pools?recursion=1')).toEqual([]);
  expect(calls[0]?.args).toContain('/var/snap/lxd/common/lxd/unix.socket');
  expect(calls[0]?.args?.[0]).toBe('--disable');
  expect(calls[0]?.args).toContain('--noproxy');
  expect(calls[0]?.args?.at(-1)).toBe('http://./1.0/storage-pools?recursion=1');
});

it.each([
  {
    exitCode: 1,
    signal: null,
    stdout: '{"type":"sync","status_code":200,"metadata":[]}',
    stderr: '',
  },
  { exitCode: 0, signal: null, stdout: '{"type":"sync","status_code":200}', stderr: '' },
  {
    exitCode: 0,
    signal: null,
    stdout: '{"type":"error","status_code":200,"metadata":[]}',
    stderr: '',
  },
  {
    exitCode: 0,
    signal: null,
    stdout: '{"type":"sync","status_code":500,"metadata":[]}',
    stderr: '',
  },
])('rejects failed or malformed observations', async (result) => {
  const exec: Exec = () => Promise.resolve(result);
  await expect(readBootstrapApi(exec, '/1.0/storage-pools')).rejects.toThrow();
});

it.each(['http://./1.0', '//./1.0', '/1.0/../other', '/1.0/%2e%2e/other'])(
  'refuses untrusted paths before execution',
  async (path) => {
    const exec: Exec = () => {
      throw new Error('unexpected');
    };
    await expect(readBootstrapApi(exec, path)).rejects.toThrow(TypeError);
  },
);
