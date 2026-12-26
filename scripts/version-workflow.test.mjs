/** Keep dependency execution outside the write-enabled proposal job. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('generation is read-only and proposal does not install dependencies', () => {
  const workflow = readFileSync('.github/workflows/version.yml', 'utf8');
  const [generate, propose] = workflow.split('\n  propose:');
  assert.match(generate, /contents: read/);
  assert.match(generate, /persist-credentials: false/);
  assert.match(generate, /npm run version-packages/);
  assert.doesNotMatch(propose, /npm (?:ci|install|run)/);
  assert.doesNotMatch(workflow, /id-token:/);
});
