import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkProposalChangelog } from './check-proposal-changelog.mjs';

test('validates an existing section while allowing a version without one', () => {
  assert.doesNotThrow(() => checkProposalChangelog('# Changelog\n', '0.0.0'));
  assert.doesNotThrow(() => checkProposalChangelog('## 0.1.0\n\n- Note\n', '0.1.0'));
  assert.throws(() => checkProposalChangelog('## 0.1.0\n\nNo bullet\n', '0.1.0'));
  assert.throws(() => checkProposalChangelog('## 0.1.0\r\n\r\n- Note\r\n', '0.1.0'));
});
