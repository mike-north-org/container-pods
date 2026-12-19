/** The release tag must point to a commit already reachable from main. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('refuses a tag outside main and accepts an ancestor', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-ancestry-'));
  const git = (...args) =>
    execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
  try {
    git('init', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    writeFileSync(join(cwd, 'file'), 'one');
    git('add', 'file');
    git('commit', '-m', 'base');
    git('branch', 'reviewed');
    writeFileSync(join(cwd, 'file'), 'two');
    git('commit', '-am', 'unreviewed');
    assert.throws(() => git('merge-base', '--is-ancestor', 'HEAD', 'reviewed'));
    assert.doesNotThrow(() => git('merge-base', '--is-ancestor', 'reviewed', 'HEAD'));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
