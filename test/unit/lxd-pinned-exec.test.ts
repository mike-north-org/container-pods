/** Instance-side observations must use the socket selected for configuration. */
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { pinnedExecScript } from '../../src/lxd/pinned-exec.js';

it('forces the local remote and the selected socket', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lxd-exec-'));
  try {
    const lxc = join(root, 'lxc');
    const log = join(root, 'observed');
    await writeFile(
      lxc,
      '#!/bin/sh\nprintf "%s\\n" "$LXD_SOCKET" "$@" > "$LOG"\nprintf "500\\n"\n',
    );
    await chmod(lxc, 0o700);
    const result = await createLocalExec()({
      command: 'sh',
      args: ['-c', pinnedExecScript, 'cpu-weight-exec', '/tmp/selected.socket', 'p', 'pod'],
      env: { PATH: `${root}:${process.env.PATH ?? ''}`, TMPDIR: root, LOG: log },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('500\n');
    const observed = await readFile(log, 'utf8');
    expect(observed.split('\n')).toEqual([
      '/tmp/selected.socket',
      '--force-local',
      '--project',
      'p',
      'exec',
      '--force-noninteractive',
      'local:pod',
      '--',
      'cat',
      '/sys/fs/cgroup/cpu.weight',
      '',
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
