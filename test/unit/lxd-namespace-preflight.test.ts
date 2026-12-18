/** Namespace validation must use the pinned init's view and reject indirection. */
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createLocalExec, type ExecRequest } from '../../src/exec.js';
import { namespacePreflightScript } from '../../src/lxd/namespace-preflight.js';

/** Exercise the helper with the selected portable shell. */
function runFixture(request: ExecRequest) {
  const shell = process.env.CONTAINER_PODS_TEST_SHELL;
  const exec = createLocalExec();
  if (shell === 'busybox')
    return exec({ ...request, command: 'busybox', args: ['sh', ...(request.args ?? [])] });
  if (shell === 'dash') return exec({ ...request, command: 'dash' });
  return exec(request);
}

it.each(['99\n', '500\n\n', '500\nextra'])(
  'rejects a mismatched or ambiguous read-back %j',
  async (readback) => {
    const root = await mkdtemp(join(tmpdir(), 'lxd-readback-'));
    try {
      const init = join(root, 'proc', '1234');
      const mount = join(init, 'root', 'sys', 'fs', 'cgroup');
      const fds = join(root, 'fds');
      await mkdir(mount, { recursive: true });
      await mkdir(fds);
      await writeFile(join(mount, 'cpu.weight'), '100\n');
      await writeFile(join(init, 'mountinfo'), '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n');
      await symlink(init, join(fds, '3'));
      await writeFile(join(fds, '4'), readback);
      const curl = join(root, 'curl');
      await writeFile(
        curl,
        '#!/bin/sh\nprintf \'%s\\n\' \'{"metadata":{"status":"Running","pid":1234}}\'\n',
      );
      await chmod(curl, 0o700);
      const result = await runFixture({
        command: 'sh',
        args: [
          '-c',
          namespacePreflightScript,
          'namespace-preflight',
          join(root, 'proc'),
          '1234',
          'socket',
          'http://lxd/state',
          fds,
          '500',
        ],
        env: { PATH: `${root}:${process.env.PATH ?? ''}` },
      });
      expect(result.exitCode).not.toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([
  ['500', true],
  ['0', false],
  ['10001', false],
  ['999999999999999999999999999999', false],
  ['5x', false],
])('validates and writes namespace weight %s', async (weight, valid) => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-namespace-'));
  try {
    const init = join(root, 'proc', '1234');
    const mount = join(init, 'root', 'sys', 'fs', 'cgroup');
    const fds = process.platform === 'linux' ? '/proc/self/fd' : join(root, 'fds');
    await mkdir(mount, { recursive: true });
    await writeFile(join(mount, 'cpu.weight'), '100\n');
    const sharedParent = join(init, 'root', 'sys', 'fs', 'cpu.weight');
    await writeFile(sharedParent, '777\n');
    await writeFile(join(init, 'mountinfo'), '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n');
    if (process.platform !== 'linux') {
      await mkdir(fds);
      await symlink(init, join(fds, '3'));
      await symlink(join(mount, 'cpu.weight'), join(fds, '4'));
    }
    const curl = join(root, 'curl');
    await writeFile(
      curl,
      '#!/bin/sh\nprintf \'%s\\n\' \'{"metadata":{"status":"Running","pid":1234}}\'\n',
    );
    await chmod(curl, 0o700);
    const result = await runFixture({
      command: 'sh',
      args: [
        '-c',
        namespacePreflightScript,
        'namespace-preflight',
        join(root, 'proc'),
        '1234',
        'socket',
        'http://lxd/state',
        fds,
        weight,
      ],
      env: { PATH: `${root}:${process.env.PATH ?? ''}` },
    });
    if (valid) expect(result.exitCode).toBe(0);
    else expect(result.exitCode).not.toBe(0);
    expect(await readFile(join(mount, 'cpu.weight'), 'utf8')).toBe(valid ? '500\n' : '100\n');
    expect(await readFile(sharedParent, 'utf8')).toBe('777\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  ['/', 'cgroup2', 'Running', 1234, 0],
  ['/other', 'cgroup2', 'Running', 1234, 1],
  ['/', 'tmpfs', 'Running', 1234, 1],
  ['/', 'cgroup2', 'Running', 1235, 1],
  ['/', 'cgroup2', 'Stopped', 1234, 1],
])('validates mount %s and init state %s %s %i', async (mountRoot, kind, status, pid, expected) => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-namespace-'));
  try {
    const proc = join(root, 'proc');
    const init = join(proc, '1234');
    const fds = process.platform === 'linux' ? '/proc/self/fd' : join(root, 'fds');
    await mkdir(join(init, 'root', 'sys', 'fs', 'cgroup'), { recursive: true });
    await writeFile(join(init, 'root', 'sys', 'fs', 'cgroup', 'cpu.weight'), '100\n');
    if (process.platform !== 'linux') {
      await mkdir(fds);
      await symlink(init, join(fds, '3'));
      await symlink(join(init, 'root', 'sys', 'fs', 'cgroup', 'cpu.weight'), join(fds, '4'));
    }
    await writeFile(
      join(init, 'mountinfo'),
      `1 0 0:1 ${mountRoot} /sys/fs/cgroup rw - ${kind} cgroup rw\n`,
    );
    const curl = join(root, 'curl');
    await writeFile(
      curl,
      `#!/bin/sh\nprintf '%s\\n' '{"metadata":{"status":"${status}","pid":${String(pid)}}}'\n`,
    );
    await chmod(curl, 0o700);
    const result = await runFixture({
      command: 'sh',
      args: [
        '-c',
        namespacePreflightScript,
        'namespace-preflight',
        proc,
        '1234',
        'socket',
        'http://lxd/state',
        fds,
        '500',
      ],
      env: { PATH: `${root}:${process.env.PATH ?? ''}` },
    });
    expect(result.exitCode).toBe(expected);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['sys', 'sys/fs', 'sys/fs/cgroup'])(
  'rejects a symlink at %s in the instance cgroup mount path',
  async (component) => {
    const root = await mkdtemp(join(tmpdir(), 'lxd-namespace-'));
    try {
      const init = join(root, 'proc', '1234');
      const fds = process.platform === 'linux' ? '/proc/self/fd' : join(root, 'fds');
      const link = join(init, 'root', component);
      await mkdir(join(link, '..'), { recursive: true });
      await mkdir(join(root, 'other'));
      await symlink(join(root, 'other'), link);
      if (process.platform !== 'linux') {
        await mkdir(fds);
        await symlink(init, join(fds, '3'));
      }
      await writeFile(join(init, 'mountinfo'), '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n');
      const curl = join(root, 'curl');
      await writeFile(
        curl,
        '#!/bin/sh\nprintf \'%s\\n\' \'{"metadata":{"status":"Running","pid":1234}}\'\n',
      );
      await chmod(curl, 0o700);
      const result = await runFixture({
        command: 'sh',
        args: [
          '-c',
          namespacePreflightScript,
          'namespace-preflight',
          join(root, 'proc'),
          '1234',
          'socket',
          'http://lxd/state',
          fds,
        ],
        env: { PATH: `${root}:${process.env.PATH ?? ''}` },
      });
      expect(result.exitCode).not.toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('rejects a symlinked cpu.weight control file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-namespace-'));
  try {
    const init = join(root, 'proc', '1234');
    const mount = join(init, 'root', 'sys', 'fs', 'cgroup');
    const fds = process.platform === 'linux' ? '/proc/self/fd' : join(root, 'fds');
    const target = join(root, 'outside');
    await mkdir(mount, { recursive: true });
    await writeFile(target, '100\n');
    await symlink(target, join(mount, 'cpu.weight'));
    if (process.platform !== 'linux') {
      await mkdir(fds);
      await symlink(init, join(fds, '3'));
    }
    await writeFile(join(init, 'mountinfo'), '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n');
    const curl = join(root, 'curl');
    await writeFile(
      curl,
      '#!/bin/sh\nprintf \'%s\\n\' \'{"metadata":{"status":"Running","pid":1234}}\'\n',
    );
    await chmod(curl, 0o700);
    const result = await runFixture({
      command: 'sh',
      args: [
        '-c',
        namespacePreflightScript,
        'namespace-preflight',
        join(root, 'proc'),
        '1234',
        'socket',
        'http://lxd/state',
        fds,
        '500',
      ],
      env: { PATH: `${root}:${process.env.PATH ?? ''}` },
    });
    expect(result.exitCode).not.toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects multiple cgroup mount entries in the pinned init mount table', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-namespace-'));
  try {
    const init = join(root, 'proc', '1234');
    const fds = process.platform === 'linux' ? '/proc/self/fd' : join(root, 'fds');
    const mount = join(init, 'root', 'sys', 'fs', 'cgroup');
    await mkdir(mount, { recursive: true });
    await writeFile(join(mount, 'cpu.weight'), '100\n');
    if (process.platform !== 'linux') {
      await mkdir(fds);
      await symlink(init, join(fds, '3'));
    }
    await writeFile(
      join(init, 'mountinfo'),
      '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n2 0 0:2 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    );
    const curl = join(root, 'curl');
    await writeFile(
      curl,
      '#!/bin/sh\nprintf \'%s\\n\' \'{"metadata":{"status":"Running","pid":1234}}\'\n',
    );
    await chmod(curl, 0o700);
    const result = await runFixture({
      command: 'sh',
      args: [
        '-c',
        namespacePreflightScript,
        'namespace-preflight',
        join(root, 'proc'),
        '1234',
        'socket',
        'http://lxd/state',
        fds,
        '500',
      ],
      env: { PATH: `${root}:${process.env.PATH ?? ''}` },
    });
    expect(result.exitCode).not.toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects missing state endpoint evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-namespace-'));
  try {
    const init = join(root, 'proc', '1234');
    const fds = process.platform === 'linux' ? '/proc/self/fd' : join(root, 'fds');
    await mkdir(join(init, 'root', 'sys', 'fs', 'cgroup'), { recursive: true });
    await writeFile(join(init, 'root', 'sys', 'fs', 'cgroup', 'cpu.weight'), '100\n');
    if (process.platform !== 'linux') {
      await mkdir(fds);
      await symlink(init, join(fds, '3'));
    }
    await writeFile(join(init, 'mountinfo'), '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n');
    const curl = join(root, 'curl');
    await writeFile(
      curl,
      '#!/bin/sh\nprintf \'%s\\n\' \'{"metadata":{"status":"Running","pid":1234}}\'\n',
    );
    await chmod(curl, 0o700);
    const result = await runFixture({
      command: 'sh',
      args: [
        '-c',
        namespacePreflightScript,
        'namespace-preflight',
        join(root, 'proc'),
        '1234',
        '',
        'http://lxd/state',
        fds,
        '500',
      ],
      env: { PATH: `${root}:${process.env.PATH ?? ''}` },
    });
    expect(result.exitCode).not.toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['0', '1', 'not-a-pid'])('rejects unsafe init PID %s before state access', async (pid) => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-namespace-'));
  try {
    const proc = join(root, 'proc');
    await mkdir(join(proc, pid), { recursive: true });
    const result = await runFixture({
      command: 'sh',
      args: [
        '-c',
        namespacePreflightScript,
        'namespace-preflight',
        proc,
        pid,
        'socket',
        'http://lxd/state',
        '/dev/fd',
      ],
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Invalid init PID');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
