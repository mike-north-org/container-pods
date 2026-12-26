/** Exercise the pull request check against actual added and modified files. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import process from 'node:process';

test('a published change fails until an empty changeset is added', () => {
  const root = mkdtempSync(join(tmpdir(), 'changeset-check-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  const check = () =>
    spawnSync(process.execPath, [resolve('scripts/changeset-required.mjs'), 'main'], { cwd: root });
  try {
    git('init', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    writeFileSync(join(root, 'package.json'), '{}');
    git('add', '.');
    git('commit', '-m', 'base');
    git('switch', '-c', 'feature');
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/index.ts'), 'export {};\n');
    git('add', '.');
    git('commit', '-m', 'feature');
    assert.equal(check().status, 1);
    mkdirSync(join(root, '.changeset'));
    writeFileSync(join(root, '.changeset/empty.md'), '---\n---\n');
    git('add', '.');
    git('commit', '-m', 'note');
    assert.equal(check().status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
