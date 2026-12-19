/** The guest fixture must expose its marker before returning its process ID. */
import { expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { markerProcessCommand } from '../support/source-reader-fixture.js';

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
