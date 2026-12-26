/** The version branch must advance normally while reflecting current main. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

test('rebuilding a version branch preserves its ancestry and takes main contents', () => {
  const root = mkdtempSync(join(tmpdir(), 'version-branch-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  try {
    git('init', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    writeFileSync(join(root, 'file'), 'base');
    git('add', '.');
    git('commit', '-m', 'base');
    git('switch', '-c', 'version');
    writeFileSync(join(root, 'file'), 'old version');
    writeFileSync(join(root, 'version-only'), 'obsolete');
    git('add', 'version-only');
    git('commit', '-am', 'version');
    const previous = git('rev-parse', 'HEAD');
    git('switch', 'main');
    writeFileSync(join(root, 'file'), 'new main');
    git('commit', '-am', 'main update');
    git('switch', 'version');
    git('merge', '-s', 'ours', '--no-edit', 'main');
    git('restore', '--source=main', '--worktree', '--staged', '.');
    assert.equal(readFileSync(join(root, 'file'), 'utf8'), 'new main');
    assert.throws(() => readFileSync(join(root, 'version-only'), 'utf8'), { code: 'ENOENT' });
    git('commit', '-am', 'new version');
    git('merge-base', '--is-ancestor', previous, 'HEAD');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
