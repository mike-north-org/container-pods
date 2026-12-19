/** Exercise both successful and missing-interpreter inspection on the runner. */
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { inspectBareNode } from '../../src/bare/inspect.js';
import { createLocalExec } from '../../src/exec.js';
import { bareTestPython } from '../support/bare-python.js';

it('observes a usable interpreter and a missing interpreter on the same root', async () => {
  expect.assertions(19);
  const root = await mkdtemp(join(tmpdir(), 'bare-inspect-'));
  try {
    const exec = createLocalExec();
    const good = await inspectBareNode({ exec, root, python: bareTestPython() });
    expect(good.os.status).toBe('ok');
    expect(good.python.status).toBe('ok');
    expect(good.root.status).toBe('ok');
    expect(good.ready.status).toBe('ok');
    expect(good.ready.value?.name).toMatch(/^inspect-/);
    const missing = await inspectBareNode({ exec, root, python: join(root, 'missing-python') });
    expect(missing.python.status).toBe('missing');
    expect(missing.root.status).toBe('unknown');
    expect(missing.ready.status).toBe('unknown');
    const exits127 = join(root, 'exits-127');
    await writeFile(
      exits127,
      "#!/bin/sh\nprintf 'container-pods:interpreter-missing\\n' >&2\nexit 127\n",
      { mode: 0o700 },
    );
    const present = await inspectBareNode({ exec, root, python: exits127 });
    expect(present.python.status).toBe('unsupported');
    expect(present.python.reason).toContain('interpreter exited with status 127');
    await rm(exits127);
    expect(await readdir(root)).toEqual([]);
    expect(await readdir(root)).toEqual([]);
    const withoutAmbientPath = await inspectBareNode({
      exec: (request) => exec({ ...request, env: request.env ?? { PATH: '/unavailable' } }),
      root,
      python: bareTestPython(),
    });
    expect(withoutAmbientPath.os.status).toBe('ok');
    expect(withoutAmbientPath.ready.status).toBe('ok');
    const invalidRoot = await inspectBareNode({
      exec,
      root: root + '/.',
      python: bareTestPython(),
    });
    expect(invalidRoot.root.status).toBe('unsupported');
    expect(invalidRoot.root.value.exists).toBeNull();
    const longPython = await inspectBareNode({ exec, root, python: root + '/' + 'x'.repeat(300) });
    expect(longPython.python.status).toBe('unsupported');
    expect(longPython.python.reason).toContain('NAME_MAX');
    expect(longPython.os.status).toBe('ok');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.skipIf(process.getuid?.() === 0)(
  'does not classify an unsearchable interpreter parent as missing',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'bare-inspect-'));
    const parent = join(root, 'locked');
    await mkdir(parent);
    const interpreter = join(parent, 'python');
    await writeFile(interpreter, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    await chmod(parent, 0o600);
    try {
      const report = await inspectBareNode({ exec: createLocalExec(), root, python: interpreter });
      expect(report.python.status).toBe('unsupported');
      expect(report.python.reason).toContain('parent');
    } finally {
      await chmod(parent, 0o700);
      await rm(root, { recursive: true, force: true });
    }
  },
);
