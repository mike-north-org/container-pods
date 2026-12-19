/** Client-default changes cannot redirect the example's daemon operations. */
import { expect, it } from 'vitest';
import { localExec } from '../../examples/lxd.js';
import type { Exec, ExecRequest } from '../../src/index.js';

it('forces local CLI requests and pins socket discovery', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', signal: null });
  };
  const pinned = localExec(exec, '/chosen/unix.socket', '/owned/config');
  await pinned({
    command: 'env',
    args: ['LXC_ALIASES=1', 'lxc', 'query', '/1.0/profiles', '--request', 'POST'],
  });
  await pinned({ command: 'env', args: ['LXC_ALIASES=1', 'lxc', 'remote', 'get-default'] });
  await pinned({ command: 'printenv', args: ['LXD_SOCKET'] });
  expect(calls[0]?.args).toContain('--force-local');
  expect(calls[1]?.args).toContain('--force-local');
  expect(calls.every((request) => request.env?.LXD_SOCKET === '/chosen/unix.socket')).toBe(true);
  expect(calls.every((request) => request.env?.LXD_CONF === '/owned/config')).toBe(true);
});
