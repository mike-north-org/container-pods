/** Deferred imports must obey the same dependency contract as eager imports. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditSpecifiers, requiredEntries } from './pack-audit.mjs';

test('checks deferred imports and rejects computed imports', () => {
  assert.throws(() =>
    auditSpecifiers("async function f() { await import('vitest'); }", {}, () => {}),
  );
  assert.throws(() => auditSpecifiers('import(name)', {}, () => {}));
  assert.doesNotThrow(() =>
    auditSpecifiers("import('jsonc-parser')", { 'jsonc-parser': '^3' }, () => {}),
  );
  assert.throws(() =>
    auditSpecifiers("import('./missing.js')", {}, () => {
      throw Error('missing');
    }),
  );
});

test('distinguishes ESM imports from require resolution', () => {
  const kinds = [];
  auditSpecifiers("import './a.js'; import('./b.js'); require('./c')", {}, (_name, kind) =>
    kinds.push(kind),
  );
  assert.deepEqual(kinds, ['import', 'import', 'require']);
});

test('requires every supported entry point', () => {
  assert.throws(() => requiredEntries({ '.': {}, './conformance': {}, './process': {} }));
  assert.doesNotThrow(() =>
    requiredEntries({ '.': {}, './conformance': {}, './readers': {}, './process': {} }),
  );
});
