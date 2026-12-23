/** Archive and source boundaries apply independently of compiler output. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateExports, validateModules, validateSourcePaths } from './pack-policy.mjs';

test('requires every export target in the archive', () => {
  assert.doesNotThrow(() =>
    validateExports({ '.': { default: './dist/index.js' }, './package.json': './package.json' }, [
      'dist/index.js',
      'package.json',
    ]),
  );
  assert.throws(() =>
    validateExports({ './package.json': './dist/missing.json' }, ['package.json']),
  );
});

test('rejects CommonJS archive modules including nested scopes', () => {
  assert.doesNotThrow(() => validateModules(['dist/lxd/bootstrap-worker.cjs'], () => 'module'));
  assert.throws(() => validateModules(['dist/adapter.cjs'], () => 'module'));
  assert.throws(() => validateModules(['dist/nested/adapter.js'], () => 'commonjs'));
  assert.doesNotThrow(() =>
    validateModules(['dist/nested/adapter.mjs', 'dist/ok.js'], () => 'module'),
  );
});

test('keeps tests and fixtures outside src', () => {
  for (const name of [
    'review-layout.test.ts',
    'feature.spec.mts',
    '__tests__/a.ts',
    '__fixtures__/a.ts',
    'nested/fixtures/host.json',
    'pod-fixtures/host.ts',
    'host.fixture.ts',
  ]) {
    assert.throws(() => validateSourcePaths([name]));
  }
  assert.doesNotThrow(() => validateSourcePaths(['readers.ts', 'bare/command.ts']));
});
