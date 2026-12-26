/** A minimal guest fixture that separates account preparation from lifecycle commands. */
import type { ExecResult } from '../../src/exec.js';

/** Simulate root account preparation and delegate the unwrapped lifecycle command. */
export function templateExec(hook: (argv: readonly string[]) => Promise<ExecResult>) {
  return async (_name: string, argv: readonly string[]): Promise<ExecResult> => {
    const ok = (stdout = ''): ExecResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (argv[0] === '/usr/bin/test') return ok();
    if (argv[0] === '/usr/bin/env' && argv[1] === '-0')
      return ok('HOME=/root\0PATH=/usr/bin:/bin\0HOSTNAME=guest\0');
    if (argv.at(-1) === '/etc/passwd') return ok('root:x:0:0:root:/root:/bin/sh\n');
    if (argv.at(-1) === '/etc/group') return ok('root:x:0:root\n');
    const offset = argv.indexOf('/usr/bin/setpriv');
    if (offset < 0) throw new Error('Unexpected guest command');
    const switchEnd = argv.indexOf('--', offset);
    const command = argv.slice(argv.indexOf('--', switchEnd + 1) + 1);
    while (command[0]?.includes('=')) command.shift();
    if (command.length === 1 && command[0] === '/bin/true') return ok();
    const marker = command
      .at(-1)
      ?.match(/echo -n ([a-zA-Z0-9-]+); \/bin\/cat \/proc\/self\/environ; echo -n \1$/)?.[1];
    if (marker) return ok(`${marker}HOME=/root\0PATH=/usr/bin:/bin\0${marker}`);
    return hook(command);
  };
}
