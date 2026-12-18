import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

it('publishes the portable conformance entrypoint', async () => {
  const manifest: unknown = JSON.parse(
    await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
  );
  expect(manifest).toMatchObject({
    exports: {
      './conformance': { types: './dist/conformance.d.ts', default: './dist/conformance.js' },
      './process': { types: './dist/process.d.ts', default: './dist/process.js' },
    },
  });
});
