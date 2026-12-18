/** Host cgroup writes must bind to a stable init and an unmounted payload. */
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createLocalExec, type ExecRequest } from '../../src/exec.js';
import { liveCpuWeightScript } from '../../src/lxd/cpu-weight-live.js';

/** Exercise the same helper under each selected POSIX shell. */
function runFixture(request: ExecRequest) {
  const shell = process.env.CONTAINER_PODS_TEST_SHELL;
  const exec = createLocalExec();
  if (shell === 'busybox')
    return exec({ ...request, command: 'busybox', args: ['sh', ...(request.args ?? [])] });
  if (shell === 'dash') return exec({ ...request, command: 'dash' });
  return exec(request);
}

/** Provide an instance-relative cgroup observation to the real helper. */
async function addGuestLxc(root: string, membership: string): Promise<void> {
  const command = join(root, 'lxc');
  const output = join(root, 'guest-cgroup');
  await writeFile(output, `${membership}\n`);
  await writeFile(
    command,
    '#!/bin/sh\ncat "$FAKE_GUEST_CGROUP"\nif test -n "${FAKE_HOST_AFTER:-}"; then printf "%s\\n" "$FAKE_HOST_AFTER" > "$FAKE_HOST_CGROUP"; fi\n',
  );
  await chmod(command, 0o700);
}

it('refuses a symlink in the payload path without modifying its target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-weight-'));
  try {
    const outside = join(root, 'outside');
    const hierarchy = join(root, 'hierarchy');
    await mkdir(outside);
    await mkdir(hierarchy);
    await writeFile(join(outside, 'cpu.weight'), '100\n');
    await symlink(outside, join(hierarchy, 'payload'));
    const result = await runFixture({
      command: 'sh',
      args: ['-c', liveCpuWeightScript, 'cpu-weight', hierarchy, 'payload', '500'],
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Symlink in cgroup path');
    expect(await readFile(join(outside, 'cpu.weight'), 'utf8')).toBe('100\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  ['0::/payload/init.scope', '0::/elsewhere', '', 'Invalid membership'],
  ['0::/payload/init.scope', '0::/init.scope', '0::/payload/new.scope', 'Host membership changed'],
  ['0::/payload/child', '0::/', '', 'Invalid membership'],
  ['0::/payload/../escape', '0::/../escape', '', 'Invalid membership'],
])('refuses inconsistent host %s and guest %s membership', async (host, guest, changed, reason) => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-weight-'));
  try {
    const hierarchy = join(root, 'hierarchy');
    const payload = join(hierarchy, 'payload');
    const proc = join(root, 'proc');
    const fds = process.platform === 'linux' ? '/proc/self/fd' : join(root, 'fds');
    const mountinfo = join(root, 'mountinfo');
    const curl = join(root, 'curl');
    const cgroup = join(proc, '1234', 'cgroup');
    await mkdir(payload, { recursive: true });
    await mkdir(join(proc, '1234'), { recursive: true });
    if (process.platform !== 'linux') {
      await mkdir(fds);
      await symlink(join(proc, '1234'), join(fds, '3'));
      await symlink(payload, join(fds, '4'));
    }
    await writeFile(cgroup, `${host}\n`);
    await writeFile(join(payload, 'cpu.weight'), '777\n');
    await writeFile(mountinfo, `1 0 0:1 / ${hierarchy} rw - cgroup2 cgroup rw\n`);
    await writeFile(
      curl,
      '#!/bin/sh\nprintf \'%s\\n\' \'{"metadata":{"status":"Running","pid":1234}}\'\n',
    );
    await chmod(curl, 0o700);
    await addGuestLxc(root, guest);
    const result = await runFixture({
      command: 'sh',
      args: [
        '-c',
        liveCpuWeightScript,
        'cpu-weight',
        hierarchy,
        'payload',
        '500',
        mountinfo,
        proc,
        '1234',
        'socket',
        'http://lxd/1.0/instances/pod/state?project=default',
        fds,
        'default',
        'pod',
      ],
      env: {
        PATH: `${root}:${process.env.PATH ?? ''}`,
        FAKE_GUEST_CGROUP: join(root, 'guest-cgroup'),
        FAKE_HOST_CGROUP: cgroup,
        FAKE_HOST_AFTER: changed,
      },
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(reason);
    expect(await readFile(join(payload, 'cpu.weight'), 'utf8')).toBe('777\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses a nested mount beneath the payload directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-weight-'));
  try {
    const hierarchy = join(root, 'hierarchy');
    const payload = join(hierarchy, 'payload');
    const mountinfo = join(root, 'mountinfo');
    await mkdir(payload, { recursive: true });
    await writeFile(join(payload, 'cpu.weight'), '100\n');
    await writeFile(
      mountinfo,
      `1 0 0:1 / ${hierarchy} rw - cgroup2 cgroup rw\n2 1 0:2 / ${payload}/nested rw - tmpfs tmpfs rw\n`,
    );
    const result = await runFixture({
      command: 'sh',
      args: ['-c', liveCpuWeightScript, 'cpu-weight', hierarchy, 'payload', '500', mountinfo],
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Mount below cgroup');
    expect(await readFile(join(payload, 'cpu.weight'), 'utf8')).toBe('100\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses a cgroup hierarchy mounted from a non-root subtree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-weight-'));
  try {
    const hierarchy = join(root, 'hierarchy');
    const payload = join(hierarchy, 'payload');
    const mountinfo = join(root, 'mountinfo');
    await mkdir(payload, { recursive: true });
    await writeFile(join(payload, 'cpu.weight'), '100\n');
    await writeFile(mountinfo, `1 0 0:1 /other ${hierarchy} rw - cgroup2 cgroup rw\n`);
    const result = await runFixture({
      command: 'sh',
      args: ['-c', liveCpuWeightScript, 'cpu-weight', hierarchy, 'payload', '500', mountinfo],
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Invalid cgroup mount root');
    expect(await readFile(join(payload, 'cpu.weight'), 'utf8')).toBe('100\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses a mount that shadows an ancestor of the payload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-weight-'));
  try {
    const hierarchy = join(root, 'hierarchy');
    const payload = join(hierarchy, 'parent', 'payload');
    const mountinfo = join(root, 'mountinfo');
    await mkdir(payload, { recursive: true });
    await writeFile(join(payload, 'cpu.weight'), '100\n');
    await writeFile(
      mountinfo,
      `1 0 0:1 / ${hierarchy} rw - cgroup2 cgroup rw\n2 1 0:2 / ${hierarchy}/parent rw - tmpfs tmpfs rw\n`,
    );
    const result = await runFixture({
      command: 'sh',
      args: [
        '-c',
        liveCpuWeightScript,
        'cpu-weight',
        hierarchy,
        'parent/payload',
        '500',
        mountinfo,
      ],
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Mount below cgroup');
    expect(await readFile(join(payload, 'cpu.weight'), 'utf8')).toBe('100\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses an ambiguous escaped mount inside the cgroup hierarchy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-weight-'));
  try {
    const hierarchy = join(root, 'hierarchy');
    const payload = join(hierarchy, 'payload');
    const mountinfo = join(root, 'mountinfo');
    await mkdir(payload, { recursive: true });
    await writeFile(join(payload, 'cpu.weight'), '100\n');
    await writeFile(
      mountinfo,
      `1 0 0:1 / ${hierarchy} rw - cgroup2 cgroup rw\n2 1 0:2 / ${hierarchy}/other\\040name rw - tmpfs tmpfs rw\n`,
    );
    const result = await runFixture({
      command: 'sh',
      args: ['-c', liveCpuWeightScript, 'cpu-weight', hierarchy, 'payload', '500', mountinfo],
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Ambiguous mount path');
    expect(await readFile(join(payload, 'cpu.weight'), 'utf8')).toBe('100\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects an init PID that is no longer present', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-weight-'));
  try {
    const hierarchy = join(root, 'hierarchy');
    const payload = join(hierarchy, 'payload');
    const proc = join(root, 'proc');
    const mountinfo = join(root, 'mountinfo');
    await mkdir(payload, { recursive: true });
    await mkdir(proc);
    await writeFile(join(payload, 'cpu.weight'), '100\n');
    await writeFile(mountinfo, `1 0 0:1 / ${hierarchy} rw - cgroup2 cgroup rw\n`);
    const result = await runFixture({
      command: 'sh',
      args: [
        '-c',
        liveCpuWeightScript,
        'cpu-weight',
        hierarchy,
        'payload',
        '500',
        mountinfo,
        proc,
        '1234',
      ],
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Cannot pin init');
    expect(await readFile(join(payload, 'cpu.weight'), 'utf8')).toBe('100\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects a changed init PID after pinning the proc directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-weight-'));
  try {
    const hierarchy = join(root, 'hierarchy');
    const payload = join(hierarchy, 'payload');
    const proc = join(root, 'proc');
    const mountinfo = join(root, 'mountinfo');
    const curl = join(root, 'curl');
    await mkdir(payload, { recursive: true });
    await mkdir(join(proc, '1234'), { recursive: true });
    await writeFile(join(payload, 'cpu.weight'), '100\n');
    await writeFile(mountinfo, `1 0 0:1 / ${hierarchy} rw - cgroup2 cgroup rw\n`);
    await writeFile(
      curl,
      '#!/bin/sh\nprintf \'%s\\n\' \'{"metadata":{"status":"Running","pid":1235}}\'\n',
    );
    await chmod(curl, 0o700);
    const result = await runFixture({
      command: 'sh',
      args: [
        '-c',
        liveCpuWeightScript,
        'cpu-weight',
        hierarchy,
        'payload',
        '500',
        mountinfo,
        proc,
        '1234',
        'socket',
        'http://lxd/1.0/instances/pod/state?project=default',
      ],
      env: { PATH: `${root}:${process.env.PATH ?? ''}` },
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Init changed');
    expect(await readFile(join(payload, 'cpu.weight'), 'utf8')).toBe('100\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects a stopped instance with the same reported PID', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-weight-'));
  try {
    const hierarchy = join(root, 'hierarchy');
    const payload = join(hierarchy, 'payload');
    const proc = join(root, 'proc');
    const mountinfo = join(root, 'mountinfo');
    const curl = join(root, 'curl');
    await mkdir(payload, { recursive: true });
    await mkdir(join(proc, '1234'), { recursive: true });
    await writeFile(join(payload, 'cpu.weight'), '100\n');
    await writeFile(mountinfo, `1 0 0:1 / ${hierarchy} rw - cgroup2 cgroup rw\n`);
    await writeFile(
      curl,
      '#!/bin/sh\nprintf \'%s\\n\' \'{"metadata":{"status":"Stopped","pid":1234}}\'\n',
    );
    await chmod(curl, 0o700);
    const result = await runFixture({
      command: 'sh',
      args: [
        '-c',
        liveCpuWeightScript,
        'cpu-weight',
        hierarchy,
        'payload',
        '500',
        mountinfo,
        proc,
        '1234',
        'socket',
        'http://lxd/1.0/instances/pod/state?project=default',
      ],
      env: { PATH: `${root}:${process.env.PATH ?? ''}` },
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Init changed');
    expect(await readFile(join(payload, 'cpu.weight'), 'utf8')).toBe('100\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects membership outside the selected payload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-weight-'));
  try {
    const hierarchy = join(root, 'hierarchy');
    const payload = join(hierarchy, 'payload');
    const proc = join(root, 'proc');
    const mountinfo = join(root, 'mountinfo');
    const curl = join(root, 'curl');
    const fds = process.platform === 'linux' ? '/proc/self/fd' : join(root, 'fds');
    await mkdir(payload, { recursive: true });
    await mkdir(join(proc, '1234'), { recursive: true });
    if (process.platform !== 'linux') {
      await mkdir(fds);
      await symlink(join(proc, '1234'), join(fds, '3'));
    }
    await writeFile(join(proc, '1234', 'cgroup'), '0::/another\n');
    await writeFile(join(payload, 'cpu.weight'), '100\n');
    await writeFile(mountinfo, `1 0 0:1 / ${hierarchy} rw - cgroup2 cgroup rw\n`);
    await writeFile(
      curl,
      '#!/bin/sh\nprintf \'%s\\n\' \'{"metadata":{"status":"Running","pid":1234}}\'\n',
    );
    await chmod(curl, 0o700);
    await addGuestLxc(root, '0::/init.scope');
    const result = await runFixture({
      command: 'sh',
      args: [
        '-c',
        liveCpuWeightScript,
        'cpu-weight',
        hierarchy,
        'payload',
        '500',
        mountinfo,
        proc,
        '1234',
        'socket',
        'http://lxd/1.0/instances/pod/state?project=default',
        fds,
        'default',
        'pod',
      ],
      env: {
        PATH: `${root}:${process.env.PATH ?? ''}`,
        FAKE_GUEST_CGROUP: join(root, 'guest-cgroup'),
      },
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Invalid membership');
    expect(await readFile(join(payload, 'cpu.weight'), 'utf8')).toBe('100\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  ['500', 'socket', true],
  ['0', 'socket', false],
  ['10001', 'socket', false],
  ['9999999999999999999999999999999999999999999', 'socket', false],
  ['500', '', false],
])('checks helper evidence for weight %s and socket %s', async (weight, socket, succeeds) => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-weight-'));
  try {
    const hierarchy = join(root, 'hierarchy');
    const payload = join(hierarchy, 'payload');
    const proc = join(root, 'proc');
    const fds = process.platform === 'linux' ? '/proc/self/fd' : join(root, 'fds');
    const mountinfo = join(root, 'mountinfo');
    const curl = join(root, 'curl');
    await mkdir(payload, { recursive: true });
    await mkdir(join(proc, '1234'), { recursive: true });
    if (process.platform !== 'linux') {
      await mkdir(fds);
      await symlink(join(proc, '1234'), join(fds, '3'));
      await symlink(payload, join(fds, '4'));
    }
    await writeFile(join(proc, '1234', 'cgroup'), '0::/payload/init.scope\n');
    await writeFile(join(payload, 'cpu.weight'), '100\n');
    await writeFile(
      mountinfo,
      `1 0 0:1 / ${hierarchy} rw - cgroup2 cgroup rw\n2 0 0:2 / /unrelated\\040space rw - tmpfs tmpfs rw\n`,
    );
    await writeFile(
      curl,
      '#!/bin/sh\nprintf \'%s\\n\' \'{"metadata":{"status":"Running","pid":1234}}\'\n',
    );
    await chmod(curl, 0o700);
    await addGuestLxc(root, '0::/init.scope');
    const result = await runFixture({
      command: 'sh',
      args: [
        '-c',
        liveCpuWeightScript,
        'cpu-weight',
        hierarchy,
        'payload',
        weight,
        mountinfo,
        proc,
        '1234',
        socket,
        'http://lxd/1.0/instances/pod/state?project=default',
        fds,
        'default',
        'pod',
      ],
      env: {
        PATH: `${root}:${process.env.PATH ?? ''}`,
        FAKE_GUEST_CGROUP: join(root, 'guest-cgroup'),
      },
    });
    if (succeeds) expect(result.exitCode).toBe(0);
    else expect(result.exitCode).not.toBe(0);
    expect(await readFile(join(payload, 'cpu.weight'), 'utf8')).toBe(succeeds ? '500\n' : '100\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
