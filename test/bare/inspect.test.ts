/** Exercise both successful and missing-interpreter inspection on the runner. */
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { inspectBareNode } from '../../src/bare/inspect.js';
import { createLocalExec } from '../../src/exec.js';
import { bareTestPython } from '../support/bare-python.js';

it('observes a usable interpreter and a missing interpreter on the same root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bare-inspect-'));
  try {
    const exec = createLocalExec();
    const good = await inspectBareNode({ exec, root, python: bareTestPython() });
    expect(good.os.status).toBe('ok');
    expect(good.python.status).toBe('ok');
    expect(good.root.status).toBe('ok');
    expect(good.rename).toEqual({ status: 'ok', value: true });
    expect(good.cleanup).toEqual({ status: 'ok', value: null });
    const missing = await inspectBareNode({ exec, root, python: join(root, 'missing-python') });
    expect(missing.python.status).toBe('missing');
    expect(missing.root.status).toBe('ok');
    expect(missing.rename.status).toBe('unsupported');
    expect(await readdir(root)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
