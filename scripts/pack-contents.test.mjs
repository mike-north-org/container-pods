/** The release archive must contain declarations and exclude development material. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateContents } from './pack-contents.mjs';

const valid = ['LICENSE', 'README.md', 'dist/index.d.ts', 'dist/index.js'];

test('accepts a release archive with declarations', () => {
  assert.doesNotThrow(() => validateContents(valid));
});

test('rejects missing required files and development artifacts', () => {
  for (const file of ['LICENSE', 'README.md', 'dist/index.d.ts']) {
    assert.throws(() => validateContents(valid.filter((entry) => entry !== file)));
  }
  for (const file of [
    'test/unit.test.js',
    'dist/foo.test.js',
    'src/fixtures/input.json',
    'collector/src/main.rs',
    'dist/build.tsbuildinfo',
  ]) {
    assert.throws(() => validateContents([...valid, file]));
  }
});
