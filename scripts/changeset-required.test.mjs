import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requiresChangeset, publishedManifestChanged } from './changeset-required.mjs';
import { isChangesetNote } from './changeset-note.mjs';

test('note paths match reader exclusions for pending and archived notes', () => {
  for (const file of ['.changeset/note.md', '.changeset/pre/note.md', '.changeset/a-123.md'])
    assert.equal(isChangesetNote(file), true);
  for (const file of [
    '.changeset/README.md',
    '.changeset/readme.md',
    '.changeset/NOTES.md',
    '.changeset/bad_name.md',
    '.changeset/.hidden.md',
    '.changeset/pre/README.md',
  ])
    assert.equal(isChangesetNote(file), false);
});

test('published changes need a newly added changeset', () => {
  assert.equal(requiresChangeset(['src/index.ts'], false, false), true);
  assert.equal(requiresChangeset(['examples/docker.mjs'], false, false), true);
  assert.equal(requiresChangeset([], true, false), true);
  assert.equal(requiresChangeset(['src/index.ts', '.changeset/example.md'], false, false), false);
  assert.equal(requiresChangeset(['docs/overview.md'], false, false), false);
  assert.equal(requiresChangeset(['src/index.ts'], false, true), false);
});

test('only added changesets satisfy the requirement', () => {
  assert.equal(requiresChangeset(['src/index.ts'], false, false, []), true);
  assert.equal(requiresChangeset(['src/index.ts'], false, false, ['.changeset/note.md']), false);
  assert.equal(requiresChangeset(['src/index.ts'], false, false, ['.changeset/README.md']), true);
});

test('manifest comparison covers runtime contract, not development metadata', () => {
  const base = {
    dependencies: { a: '1' },
    exports: { '.': './index.js' },
    engines: { node: '>=22' },
  };
  assert.equal(
    publishedManifestChanged(base, {
      ...base,
      devDependencies: { x: '1' },
      scripts: { test: 'test' },
    }),
    false,
  );
  assert.equal(publishedManifestChanged(base, { ...base, scripts: { install: 'install' } }), true);
  assert.equal(publishedManifestChanged(base, { ...base, version: '1.0.0' }), true);
  for (const field of ['dependencies', 'exports', 'engines']) {
    assert.equal(publishedManifestChanged(base, { ...base, [field]: {} }), true);
  }
});

test('all shipped manifest fields require a release decision', () => {
  for (const field of [
    'files',
    'exports',
    'types',
    'engines',
    'bin',
    'sideEffects',
    'dependencies',
    'optionalDependencies',
    'peerDependencies',
    'bundledDependencies',
    'bundleDependencies',
  ]) {
    assert.equal(publishedManifestChanged({}, { [field]: 'changed' }), true, field);
  }
});

test('lockfile-only changes do not require a changeset', () => {
  assert.equal(requiresChangeset(['package-lock.json'], false, false, []), false);
});
