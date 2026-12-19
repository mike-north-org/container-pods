/** Relative documentation links must resolve against the containing document. */
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateLocalLinks } from './check-docs.mjs';

test('checks relative links while ignoring code and remote URLs', () => {
  const root = mkdtempSync(join(tmpdir(), 'docs-links-'));
  try {
    writeFileSync(join(root, 'exists.ts'), '');
    assert.doesNotThrow(() =>
      validateLocalLinks(
        '[example](exists.ts) ` [x](missing) ` [web](https://example.com)',
        join(root, 'README.md'),
      ),
    );
    assert.throws(
      () => validateLocalLinks('[example](missing.ts)', join(root, 'README.md')),
      /missing\.ts/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
