import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasRelease } from './check-changelog.mjs';

test('requires an exact version heading, including prerelease identifiers', () => {
  const changelog = '# Changelog\n\n## 0.1.0-rc.1\n\nNotes\n\n## 0.1.0\n';
  assert.equal(hasRelease(changelog, '0.1.0-rc.1'), true);
  assert.equal(hasRelease(changelog, '0.1.0'), true);
  assert.equal(hasRelease(changelog, '0.1.0-rc.2'), false);
  assert.equal(hasRelease('## 0.1.00\n', '0.1.0'), false);
  assert.equal(hasRelease('text 0.1.0\n### 0.1.0\n', '0.1.0'), false);
});
