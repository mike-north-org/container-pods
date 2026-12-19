import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasRelease } from './check-changelog.mjs';

test('requires an exact version heading, including prerelease identifiers', () => {
  const changelog = '# Changelog\n\n## 0.1.0-rc.1\n\n- Notes\n\n## 0.1.0\n\n- Notes\n';
  assert.equal(hasRelease(changelog, '0.1.0-rc.1'), true);
  assert.equal(hasRelease(changelog, '0.1.0'), true);
  assert.equal(hasRelease(changelog, '0.1.0-rc.2'), false);
  assert.equal(hasRelease('## 0.1.00\n', '0.1.0'), false);
  assert.equal(hasRelease('text 0.1.0\n### 0.1.0\n', '0.1.0'), false);
});

test('requires a real heading and substantive release notes', () => {
  for (const text of [
    '```md\n```markdown\n## 0.1.0\n- notes\n```',
    '<!--\n## 0.1.0\n- notes\n-->',
    '## 0.1.0\n\n  ## 0.2.0\n- notes',
    '## 0.1.0\n<!-- notes -->',
  ]) {
    assert.equal(hasRelease(text, '0.1.0'), false);
  }
});

test('ignores literal comment markers inside fenced examples', () => {
  assert.equal(hasRelease('```\n<!--\n```\n\n## 0.1.0\n- notes\n', '0.1.0'), true);
});
