/** Host cgroup writes must bind to a stable init and an unmounted payload. */
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { liveCpuWeightScript } from '../../src/lxd/cpu-weight-live.js';

it('refuses a symlink in the payload path without modifying its target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-weight-'));
  try {
    const outside = join(root, 'outside');
    const hierarchy = join(root, 'hierarchy');
    await mkdir(outside);
    await mkdir(hierarchy);
    await writeFile(join(outside, 'cpu.weight'), '100\n');
    await symlink(outside, join(hierarchy, 'payload'));
    const result = await createLocalExec()({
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
    const result = await createLocalExec()({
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
    const result = await createLocalExec()({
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
    const result = await createLocalExec()({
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
    const result = await createLocalExec()({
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
    const result = await createLocalExec()({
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
    const fds = join(root, 'fds');
    await mkdir(payload, { recursive: true });
    await mkdir(join(proc, '1234'), { recursive: true });
    await mkdir(fds);
    await symlink(join(proc, '1234'), join(fds, '3'));
    await writeFile(join(proc, '1234', 'cgroup'), '0::/another\n');
    await writeFile(join(payload, 'cpu.weight'), '100\n');
    await writeFile(mountinfo, `1 0 0:1 / ${hierarchy} rw - cgroup2 cgroup rw\n`);
    await writeFile(
      curl,
      '#!/bin/sh\nprintf \'%s\\n\' \'{"metadata":{"status":"Running","pid":1234}}\'\n',
    );
    await chmod(curl, 0o700);
    const result = await createLocalExec()({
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
      ],
      env: { PATH: `${root}:${process.env.PATH ?? ''}` },
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Invalid membership');
    expect(await readFile(join(payload, 'cpu.weight'), 'utf8')).toBe('100\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('writes through the pinned payload directory after verifying the init', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-weight-'));
  try {
    const hierarchy = join(root, 'hierarchy');
    const payload = join(hierarchy, 'payload');
    const proc = join(root, 'proc');
    const fds = join(root, 'fds');
    const mountinfo = join(root, 'mountinfo');
    const curl = join(root, 'curl');
    await mkdir(payload, { recursive: true });
    await mkdir(join(proc, '1234'), { recursive: true });
    await mkdir(fds);
    await symlink(join(proc, '1234'), join(fds, '3'));
    await symlink(payload, join(fds, '4'));
    await writeFile(join(proc, '1234', 'cgroup'), '0::/payload/init.scope\n');
    await writeFile(join(payload, 'cpu.weight'), '100\n');
    await writeFile(mountinfo, `1 0 0:1 / ${hierarchy} rw - cgroup2 cgroup rw\n`);
    await writeFile(
      curl,
      '#!/bin/sh\nprintf \'%s\\n\' \'{"metadata":{"status":"Running","pid":1234}}\'\n',
    );
    await chmod(curl, 0o700);
    const result = await createLocalExec()({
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
      ],
      env: { PATH: `${root}:${process.env.PATH ?? ''}` },
    });
    expect(result.exitCode).toBe(0);
    expect(await readFile(join(payload, 'cpu.weight'), 'utf8')).toBe('500\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
