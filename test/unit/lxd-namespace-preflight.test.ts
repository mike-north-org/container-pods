/** The helper must reject uncertain namespace and mount observations before writing. */
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { namespacePreflightScript } from '../../src/lxd/namespace-preflight.js';

it('retains a successfully opened descriptor across commands', async () => {
  const shell = process.env.CONTAINER_PODS_TEST_SHELL;
  const command =
    shell === 'busybox' ? '/usr/bin/busybox' : shell === 'dash' ? '/bin/dash' : '/bin/sh';
  const program =
    'command exec 3< "$1" || exit 1; IFS= read -r value <&3; test "$value" = retained';
  const root = await mkdtemp(join(tmpdir(), 'namespace-fd-'));
  try {
    const source = join(root, 'source');
    await writeFile(source, 'retained\n');
    const args = ['-c', program, 'fixture', source];
    const result = await createLocalExec()({
      command,
      args: shell === 'busybox' ? ['sh', ...args] : args,
    });
    expect(result.exitCode).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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
  ['pin failure', '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n', 1234, 'badpin', false],
  [
    'read open failure',
    '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    1234,
    'badread',
    false,
  ],
  ['host changes', '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n', 1234, 'hostchange', false],
  [
    'relative changes',
    '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    1234,
    'relativechange',
    false,
  ],
  ['non-suffix', '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n', 1234, 'nonsuffix', false],
  ['wrong payload', '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n', 1234, 'wrong', false],
  ['nested payload', '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n', 1234, 'nested', false],
  [
    'missing control',
    '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    1234,
    'missingcontrol',
    false,
  ],
  [
    'write open failure',
    '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    1234,
    'badwrite',
    false,
  ],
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
    const hierarchy = join(root, 'hierarchy');
    const payload =
      mode === 'nested'
        ? join(hierarchy, 'lxc.payload.pod', 'child', 'lxc.payload.pod')
        : join(hierarchy, 'lxc.payload.pod');
    const weight = join(payload, 'cpu.weight');
    const mount = join(root, 'mountinfo');
    await mkdir(init, { recursive: true });
    await mkdir(payload, { recursive: true });
    await mkdir(fds);
    await symlink(init, join(fds, '3'));
    await symlink(mode === 'badwrite' ? root : weight, join(fds, '4'));
    if (mode === 'mismatch' || mode === 'extra') {
      const readback = join(root, 'readback');
      await writeFile(readback, mode === 'mismatch' ? '99\n' : '500\n\n');
      await symlink(readback, join(fds, '5'));
    } else await symlink(mode === 'badread' ? join(root, 'missing') : weight, join(fds, '5'));
    if (mode !== 'missingcontrol') await writeFile(weight, '100\n');
    await writeFile(
      join(init, 'cgroup'),
      mode === 'wrong'
        ? '0::/wrong/init.scope\n'
        : mode === 'nested'
          ? '0::/lxc.payload.pod/child/lxc.payload.pod/init.scope\n'
          : '0::/lxc.payload.pod/init.scope\n',
    );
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
      const action =
        mode === 'hostchange'
          ? 'printf "0::/lxc.payload.pod/other\\n" > "$FIX_FDS/3/cgroup"\nprintf "0::/init.scope\\n"'
          : mode === 'relativechange'
            ? 'if test -e "$FIX_FDS/seen"; then printf "0::/other\\n"; else : > "$FIX_FDS/seen"; printf "0::/init.scope\\n"; fi'
            : mode === 'nonsuffix'
              ? 'printf "0::/elsewhere\\n"'
              : 'printf "0::/init.scope\\n"';
      await writeFile(
        nsenter,
        mode === 'fail'
          ? '#!/bin/sh\nexit 1\n'
          : `#!/bin/sh\ntest "$1" = "--cgroup=$FIX_FDS/3/ns/cgroup" || exit 1\ntest "$2" = -- || exit 1\n${action}\n`,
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
      mode === 'badpin' ? join(root, 'missing-proc') : join(root, 'proc'),
      '1234',
      'socket',
      'http://lxd/state',
      fds,
      weightInput,
      'lxc.payload.pod',
      mount,
      hierarchy,
    ];
    const result = await createLocalExec()({
      command,
      args: shell === 'busybox' ? ['sh', ...args] : args,
      env: { PATH: root, FIX_MOUNT: mount, FIX_WEIGHT: weight, FIX_FDS: fds },
    });
    if (succeeds) expect(result.exitCode).toBe(0);
    else {
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).toBe(
        ['badread', 'mismatch', 'extra'].includes(mode) ? '' : 'cpu-weight-preflight-refused\n',
      );
      expect(result.stderr.trim()).not.toBe('');
      if (mode === 'missing') expect(result.stderr).toContain('nsenter unavailable');
      if (mode === 'badpin') expect(result.stderr).toBe('Cannot pin init\n');
      if (mode === 'badread') expect(result.stderr).toBe('Cannot reopen cpu.weight for reading\n');
      if (mode === 'missingcontrol') expect(result.stderr).toBe('Cannot open cpu.weight\n');
      if (mode === 'badwrite')
        expect(result.stderr).toContain('Cannot open cpu.weight for writing');
      if (mode === 'fail') expect(result.stderr).toContain('Cannot read namespace membership');
      if (pid !== 1234) expect(result.stderr).toContain('Init changed or stopped');
      if (['mount root', 'filesystem', 'multiple mounts'].includes(_label))
        expect(result.stderr).toContain('Invalid host cgroup mount');
      if (['hostchange', 'relativechange', 'nonsuffix', 'wrong'].includes(mode))
        expect(result.stderr).toContain('Invalid or changed membership');
      if (mode === 'nested') expect(result.stderr).toBe('Invalid or changed membership\n');
      if (mode === 'mismatch') expect(result.stderr).toBe('CPU weight read-back mismatch\n');
      if (mode === 'badwrite') expect(result.stderr).toBe('Cannot open cpu.weight for writing\n');
    }
    if (mode !== 'missingcontrol')
      expect(await readFile(weight, 'utf8')).toBe(
        succeeds || mode === 'mismatch' || mode === 'extra' || mode === 'badread'
          ? '500\n'
          : '100\n',
      );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
