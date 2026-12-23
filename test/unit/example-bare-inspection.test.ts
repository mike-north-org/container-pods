/** Inspection failures cannot strand their probe in the caller's root. */
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

vi.mock('container-pods', async (original) => ({
  ...(await original<typeof import('container-pods')>()),
  inspectBareNode: async ({ root }: { root: string }) => {
    await mkdir(join(root, 'inspect-pod'));
    await writeFile(join(root, 'inspect-pod', 'state'), 'published');
    return {
      os: { status: 'ok' },
      python: { status: 'ok' },
      root: { status: 'ok' },
      ready: { status: 'unsupported', reason: 'remove failed' },
    };
  },
}));

it('removes an inspection pod left after failed removal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bare-inspection-test-'));
  try {
    await writeFile(join(root, 'existing'), 'keep');
    vi.stubEnv('BARE_EXAMPLE_ROOT', root);
    vi.stubEnv('BARE_EXAMPLE_PYTHON', '/python');
    const { main } = await import('../../examples/bare.js');
    await expect(main()).rejects.toThrow('Bare example failed');
    expect(await readdir(root)).toEqual(['existing']);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
