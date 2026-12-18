import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { failingExportProgram } from '../support/archive-fixture.js';

it('does not mark the injected failure if the partial write fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'container-pods-test-'));
  try {
    const script = join(directory, 'lxc');
    await writeFile(script, failingExportProgram, { mode: 0o755 });
    const result = await createLocalExec()({
      command: script,
      args: ['a', 'b', 'c', 'd', 'e', 'f', join(directory, 'missing', 'archive')],
    });
    expect(result.exitCode).not.toBe(0);
    await expect(readFile(join(directory, 'called'))).rejects.toThrow();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
