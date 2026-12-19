/** The instance mount view must identify a unique cgroup namespace root. */
import { expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { cgroupMountAwk } from '../../src/lxd/cgroup-mountinfo.js';

it('accepts a normal sysfs ancestor and cgroup2 mount', async () => {
  const result = await createLocalExec()({
    command: 'awk',
    args: ['-v', 'target=/sys/fs/cgroup/parent/lxc.payload.pod', cgroupMountAwk],
    stdin: '1 0 0:1 / /sys rw - sysfs sysfs rw\n2 1 0:2 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
  });
  expect(result.exitCode).toBe(0);
});

it.each([
  ['1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n', 0],
  [
    '1 0 0:1 / /sys/fs/cgroup rw shared:4 - cgroup2 cgroup rw\n2 0 0:2 / /unrelated\\040space rw - tmpfs tmpfs rw\n',
    0,
  ],
  ['1 0 0:1 /other /sys/fs/cgroup rw - cgroup2 cgroup rw\n', 1],
  ['1 0 0:1 / /sys/fs/cgroup rw - tmpfs tmpfs rw\n', 1],
  [
    '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n2 0 0:2 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    1,
  ],
  ['1 0 0:1 / /sys/fs/cgroup rw cgroup2 cgroup rw\n', 1],
  [
    '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n2 1 0:2 / /sys/fs/cgroup/cpu.weight rw - tmpfs tmpfs rw\n',
    1,
  ],
  ['', 1],
])('verifies the cgroup mount in %s', async (mountinfo, status) => {
  const result = await createLocalExec()({
    command: 'awk',
    args: [cgroupMountAwk],
    stdin: mountinfo,
  });
  expect(result.exitCode).toBe(status);
});

it.each([
  'parent',
  'parent/lxc.payload.pod',
  'parent/lxc.payload.pod/child',
  'parent/lxc.payload.pod/cpu.weight',
])('rejects shadow mount %s', async (shadow) => {
  const mountinfo = `1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n2 1 0:2 / /sys/fs/cgroup/${shadow} rw - tmpfs tmpfs rw\n`;
  const result = await createLocalExec()({
    command: 'awk',
    args: ['-v', 'target=/sys/fs/cgroup/parent/lxc.payload.pod', cgroupMountAwk],
    stdin: mountinfo,
  });
  expect(result.exitCode).not.toBe(0);
});
