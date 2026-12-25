/** The release archive must contain declarations and exclude development material. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateContents } from './pack-contents.mjs';

const valid = [
  'examples/docker/devcontainer.json',
  'examples/docker.mjs',
  'package.json',
  'LICENSE',
  'README.md',
  'dist/index.d.ts',
  'dist/index.js',
  'dist/lxd/bootstrap-worker.cjs',
];
const expected = ['dist/index.d.ts', 'dist/index.js'];

test('accepts a release archive with declarations', () => {
  assert.doesNotThrow(() => validateContents(valid, expected));
});

test('rejects missing required files and development artifacts', () => {
  for (const file of [
    'examples/docker/devcontainer.json',
    'examples/docker.mjs',
    'package.json',
    'LICENSE',
    'README.md',
    'dist/index.d.ts',
    'dist/lxd/bootstrap-worker.cjs',
  ]) {
    assert.throws(() =>
      validateContents(
        valid.filter((entry) => entry !== file),
        expected,
      ),
    );
  }
  for (const file of [
    'test/unit.test.js',
    'dist/foo.test.js',
    'src/fixtures/input.json',
    'collector/src/main.rs',
    'dist/build.tsbuildinfo',
    'dist/__fixtures__/host.json',
    'dist/__fixtures__/host.js',
    'dist/index.js.map',
    'dist/host.fixture.js',
  ]) {
    assert.throws(() => validateContents([...valid, file], expected));
  }
});
