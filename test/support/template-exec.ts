/** A minimal guest fixture that separates account preparation from lifecycle commands. */
import type { ExecResult } from '../../src/exec.js';

/** Simulate root account preparation and delegate the unwrapped lifecycle command. */
export function templateExec(hook: (argv: readonly string[]) => Promise<ExecResult>) {
  return async (_name: string, argv: readonly string[]): Promise<ExecResult> => {
    const ok = (stdout = ''): ExecResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (argv[0] === 'env') return ok('HOME=/root\0PATH=/usr/bin:/bin\0HOSTNAME=guest\0');
    if (argv[0] === 'getent') return ok('root:x:0:0:root:/root:/bin/sh\n');
    const offset = argv.indexOf('template');
    if (offset < 0) throw new Error('Unexpected guest command');
    let command = argv.slice(offset + 2);
    if (command.length === 1 && command[0] === 'true') return ok();
    if (command[0] === 'env') {
      command = command.slice(3);
      while (command[0]?.includes('=')) command = command.slice(1);
    }
    const marker = command
      .at(-1)
      ?.match(/^echo -n ([a-zA-Z0-9-]+); cat \/proc\/self\/environ; echo -n \1$/)?.[1];
    if (marker) return ok(`${marker}HOME=/root\0PATH=/usr/bin:/bin\0${marker}`);
    return hook(command);
  };
}
