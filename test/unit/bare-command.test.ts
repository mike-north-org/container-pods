import { expect, it } from 'vitest';
import { runBareCommand } from '../../src/bare/command.js';
import type { ExecRequest } from '../../src/exec.js';

it('passes the request to the caller executor and returns successful output', async () => {
  const calls: ExecRequest[] = [];
  const result = await runBareCommand(
    (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: 'ok', stderr: '' });
    },
    { command: 'example', args: ['--', '/tmp/a b'] },
  );
  expect(calls).toEqual([{ command: 'example', args: ['--', '/tmp/a b'] }]);
  expect(result.stdout).toBe('ok');
});

it('rejects a failed or signalled node operation', async () => {
  await expect(
    runBareCommand(
      () =>
        Promise.resolve({
          exitCode: 1,
          signal: null,
          stdout: '',
          stderr: 'failed',
        }),
      { command: 'example' },
    ),
  ).rejects.toThrow('failed');
  await expect(
    runBareCommand(
      () =>
        Promise.resolve({
          exitCode: null,
          signal: 'SIGTERM',
          stdout: '',
          stderr: '',
        }),
      { command: 'example' },
    ),
  ).rejects.toThrow();
});
