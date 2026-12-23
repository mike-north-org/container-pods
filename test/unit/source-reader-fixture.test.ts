/** The guest fixture must expose its marker before returning its process ID. */
import { expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { markerProcessCommand, markerReadyCommand } from '../support/source-reader-fixture.js';
import { mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('requires the final executable and an exact environment record', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reader-ready-'));
  const exec = createLocalExec();
  const probe = () =>
    exec({
      command: 'perl',
      args: ['-e', markerReadyCommand, join(dir, 'exe'), join(dir, 'environ')],
    });
  try {
    await symlink('/bin/sh', join(dir, 'exe'));
    await writeFile(join(dir, 'environ'), 'container=reader-marker\0');
    expect((await probe()).exitCode).not.toBe(0);
    await unlink(join(dir, 'exe'));
    await symlink('/bin/sleep', join(dir, 'exe'));
    await writeFile(join(dir, 'environ'), 'unrelated=prefix-container=reader-marker\0');
    expect((await probe()).exitCode).not.toBe(0);
    await writeFile(join(dir, 'environ'), 'container=reader-marker\0');
    expect((await probe()).exitCode).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== 'linux')('waits for the selected process marker', async () => {
  const exec = createLocalExec();
  const start = await exec({ command: 'sh', args: ['-c', markerProcessCommand] });
  expect(start.exitCode).toBe(0);
  const pid = start.stdout.trim();
  try {
    const result = await exec({ command: 'cat', args: [`/proc/${pid}/environ`] });
    expect(result.stdout.split('\0')).toContain('container=reader-marker');
  } finally {
    await exec({ command: 'kill', args: [pid] });
  }
});
