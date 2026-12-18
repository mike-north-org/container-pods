/** The helper must reject uncertain namespace and mount observations before writing. */
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { namespacePreflightScript } from '../../src/lxd/namespace-preflight.js';

it.each([
  ['success', '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n', 1234, 'pass', true],
  ['mount root', '1 0 0:1 /other /sys/fs/cgroup rw - cgroup2 cgroup rw\n', 1234, 'pass', false],
  ['filesystem', '1 0 0:1 / /sys/fs/cgroup rw - tmpfs tmpfs rw\n', 1234, 'pass', false],
  [
    'multiple mounts',
    '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n2 0 0:2 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    1234,
    'pass',
    false,
  ],
  ['changed PID', '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n', 1235, 'pass', false],
  ['failed entry', '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n', 1234, 'fail', false],
  ['missing nsenter', '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n', 1234, 'missing', false],
  ['zero', '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n', 1234, 'pass', false, '0'],
  ['too large', '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n', 1234, 'pass', false, '10001'],
  [
    'oversized digits',
    '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    1234,
    'pass',
    false,
    '999999999999999999999',
  ],
  ['non-digit', '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n', 1234, 'pass', false, '5x'],
  [
    'read-back mismatch',
    '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    1234,
    'mismatch',
    false,
  ],
  [
    'extra read-back record',
    '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    1234,
    'extra',
    false,
  ],
])('handles %s', async (_label, mountinfo, pid, mode, succeeds, weightInput = '500') => {
  const root = await mkdtemp(join(tmpdir(), 'namespace-weight-'));
  try {
    const init = join(root, 'proc', '1234');
    const fds = join(root, 'fds');
    const weight = join(root, 'cpu.weight');
    const mount = join(root, 'mountinfo');
    await mkdir(init, { recursive: true });
    await mkdir(fds);
    await symlink(init, join(fds, '3'));
    await symlink(weight, join(fds, '4'));
    if (mode === 'mismatch' || mode === 'extra') {
      const readback = join(root, 'readback');
      await writeFile(readback, mode === 'mismatch' ? '99\n' : '500\n\n');
      await symlink(readback, join(fds, '5'));
    } else await symlink(weight, join(fds, '5'));
    await writeFile(weight, '100\n');
    await writeFile(mount, mountinfo);
    const curl = join(root, 'curl');
    await writeFile(
      curl,
      `#!/bin/sh\nprintf '%s\\n' '{"metadata":{"status":"Running","pid":${String(pid)}}}'\n`,
    );
    await chmod(curl, 0o700);
    const awk = join(root, 'awk');
    await symlink('/usr/bin/awk', awk);
    if (mode !== 'missing') {
      const nsenter = join(root, 'nsenter');
      await writeFile(
        nsenter,
        mode === 'fail'
          ? '#!/bin/sh\nexit 1\n'
          : '#!/bin/sh\ntest "$1" = "--mount=$FIX_FDS/3/ns/mnt" || exit 1\ntest "$2" = "--cgroup=$FIX_FDS/3/ns/cgroup" || exit 1\ntest "$3" = -- || exit 1\nshift 3\nexec /bin/sh -c "$3" "$4" "$5" "$FIX_MOUNT" "$FIX_WEIGHT" "$FIX_FDS"\n',
      );
      await chmod(nsenter, 0o700);
    }
    const shell = process.env.CONTAINER_PODS_TEST_SHELL;
    const command =
      shell === 'busybox' ? '/usr/bin/busybox' : shell === 'dash' ? '/bin/dash' : '/bin/sh';
    const args = [
      '-c',
      namespacePreflightScript,
      'fixture',
      join(root, 'proc'),
      '1234',
      'socket',
      'http://lxd/state',
      fds,
      weightInput,
    ];
    const result = await createLocalExec()({
      command,
      args: shell === 'busybox' ? ['sh', ...args] : args,
      env: { PATH: root, FIX_MOUNT: mount, FIX_WEIGHT: weight, FIX_FDS: fds },
    });
    if (succeeds) expect(result.exitCode).toBe(0);
    else {
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.trim()).not.toBe('');
    }
    expect(await readFile(weight, 'utf8')).toBe(
      succeeds || mode === 'mismatch' || mode === 'extra' ? '500\n' : '100\n',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
