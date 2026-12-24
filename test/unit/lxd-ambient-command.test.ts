import { expect, it } from 'vitest';
import { ambientCommand } from '../../src/lxd/ambient-command.js';
import type { ExecRequest } from '../../src/exec.js';

it('passes the request unchanged and surfaces client diagnostics', async () => {
  const calls: ExecRequest[] = [];
  await expect(
    ambientCommand(
      (request) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: 'denied' });
      },
      ['start', '--', 'example'],
    ),
  ).rejects.toMatchObject({ message: 'lxc failed', providerDiagnostic: 'denied' });
  expect(calls).toEqual([{ command: 'lxc', args: ['start', '--', 'example'] }]);
});
