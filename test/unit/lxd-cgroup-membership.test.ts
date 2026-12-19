/** Derive a payload only from stable kernel-rendered membership samples. */
import { expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { cgroupMembershipAwk } from '../../src/lxd/cgroup-membership.js';

it.each([
  [
    '0::/lxc.payload.pod/init.scope',
    '0::/init.scope',
    '0::/lxc.payload.pod/init.scope',
    '0::/init.scope',
    true,
  ],
  [
    '0::/lxc.payload.pod/init.scope',
    '0::/init.scope',
    '0::/lxc.payload.pod/other',
    '0::/init.scope',
    false,
  ],
  [
    '0::/lxc.payload.pod/init.scope',
    '0::/init.scope',
    '0::/lxc.payload.pod/init.scope',
    '0::/other',
    false,
  ],
  [
    '0::/lxc.payload.pod/init.scope',
    '0::/other',
    '0::/lxc.payload.pod/init.scope',
    '0::/other',
    false,
  ],
  ['0::/wrong/init.scope', '0::/init.scope', '0::/wrong/init.scope', '0::/init.scope', false],
])('validates membership %s %s %s %s', async (h1, r1, h2, r2, valid) => {
  const result = await createLocalExec()({
    command: 'awk',
    args: ['-v', 'expected=lxc.payload.pod', cgroupMembershipAwk],
    stdin: `${h1}\n${r1}\n${h2}\n${r2}\n`,
  });
  if (valid) {
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('lxc.payload.pod\n');
  } else expect(result.exitCode).not.toBe(0);
});
