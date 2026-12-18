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
    '/test/python',
    'pass',
    ['--', '/tmp/a b'],
  );
  expect(calls).toEqual([
    {
      command: '/test/python',
      args: ['-I', '-S', '-B', '-c', expect.stringMatching(/exec\("pass"\)$/), '--', '/tmp/a b'],
      env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' },
      stdin: undefined,
    },
  ]);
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
      '/test/python',
      'pass',
      [],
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
      '/test/python',
      'pass',
      [],
    ),
  ).rejects.toThrow();
});
