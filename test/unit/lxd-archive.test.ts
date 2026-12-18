import { describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { createLocalExec, type Exec, type ExecRequest } from '../../src/exec.js';

describe('LXD archives', () => {
  it('passes a newline-bearing parent literally and requires rename-only publication', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
    await driver.export('ctr-1', '/tmp/folder\n/archive');
    expect(calls[0]?.args).toContain('/tmp/folder\n');
    expect(calls[0]?.args?.[1]).toContain('--no-copy');
    expect(calls[0]?.args?.[1]).not.toContain('dirname');
  });
  it('stages an instance-only export beside its destination', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
    await driver.export('ctr-1', '/tmp/archive');
    expect(calls[0]?.command).toBe('sh');
    expect(calls[0]?.args?.slice(2)).toEqual([
      'container-pods-export',
      'ctr-1',
      '/tmp/archive',
      'default',
      '/tmp',
    ]);
    const script = calls[0]?.args?.[1] ?? '';
    expect(script).toContain('mktemp -d');
    expect(script).toContain('--instance-only');
    expect(script.indexOf('lxc --project')).toBeLessThan(script.indexOf('mv --no-copy'));
  });

  it('imports into the supplied storage pool', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
    await driver.import('/tmp/archive', 'ctr-1', 'pool-a');
    expect(calls[0]?.args).toEqual([
      'LXC_ALIASES=1',
      'lxc',
      '--project',
      'default',
      'import',
      '--storage',
      'pool-a',
      '--',
      '/tmp/archive',
      'ctr-1',
    ]);
  });

  it('leaves an existing archive intact when export fails after writing data', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'container-pods-test-'));
    try {
      const archive = join(directory, 'archive');
      await writeFile(archive, 'original');
      await writeFile(
        join(directory, 'lxc'),
        '#!/bin/sh\nprintf called > "${0%/*}/called"\nprintf partial > "$7"\nexit 1\n',
        { mode: 0o755 },
      );
      const local = createLocalExec();
      const exec: Exec = (request) =>
        local({ ...request, env: { PATH: `${directory}:/usr/bin:/bin` } });
      const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
      await expect(driver.export('ctr-1', archive)).rejects.toThrow();
      expect(await readFile(join(directory, 'called'), 'utf8')).toBe('called');
      expect(await readFile(archive, 'utf8')).toBe('original');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('cleans staging and preserves bytes when publication fails in a newline-bearing directory', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'container-pods-test-'));
    try {
      const parent = join(directory, 'folder\n');
      await mkdir(parent);
      const archive = join(parent, 'archive');
      await writeFile(archive, 'original');
      await writeFile(join(directory, 'lxc'), '#!/bin/sh\nprintf new > "$7"\n', { mode: 0o755 });
      await writeFile(
        join(directory, 'mv'),
        '#!/bin/sh\nprintf called > "${0%/*}/mv-called"\nexit 1\n',
        { mode: 0o755 },
      );
      const local = createLocalExec();
      const exec: Exec = (request) =>
        local({ ...request, env: { PATH: `${directory}:/usr/bin:/bin` } });
      const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
      await expect(driver.export('ctr-1', archive)).rejects.toThrow();
      expect(await readFile(join(directory, 'mv-called'), 'utf8')).toBe('called');
      expect(await readFile(archive, 'utf8')).toBe('original');
      expect(await readdir(parent)).toEqual(['archive']);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
