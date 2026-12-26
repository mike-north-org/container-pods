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
    writeFileSync(join(root, 'package.json'), '{"name":"container-pods","version":"0.0.0"}');
    mkdirSync(join(root, '.changeset'));
    writeFileSync(join(root, '.changeset/config.json'), '{}');
    writeFileSync(join(root, '.changeset/existing.md'), '---\n---\n');
    git('add', '.');
    git('commit', '-m', 'base');
    git('switch', '-c', 'feature');
    writeFileSync(join(root, 'package-lock.json'), '{}');
    git('add', '.');
    git('commit', '-m', 'lockfile');
    assert.equal(check().status, 0);
    writeFileSync(
      join(root, 'package.json'),
      '{"name":"container-pods","version":"0.0.0","os":["linux"]}',
    );
    git('add', '.');
    git('commit', '-m', 'published files');
    assert.equal(check().status, 1);
    writeFileSync(join(root, '.changeset/typo.md'), "---\n'container-podss': patch\n---\n\nNote\n");
    git('add', '.');
    git('commit', '-m', 'unknown package');
    assert.notEqual(check().status, 0);
    git('rm', '.changeset/typo.md');
    git('commit', '-m', 'remove unknown package');
    writeFileSync(
      join(root, 'package.json'),
      '{"name":"container-pods","version":"0.0.0","type":"module"}',
    );
    git('add', '.');
    git('commit', '-m', 'package type');
    assert.equal(check().status, 1);
    writeFileSync(join(root, '.changeset/existing.md'), '---\n---\n\nUpdated\n');
    git('add', '.');
    git('commit', '-m', 'modify existing note');
    assert.equal(check().status, 1);
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/index.ts'), 'export {};\n');
    git('add', '.');
    git('commit', '-m', 'feature');
    assert.equal(check().status, 1);
    writeFileSync(join(root, '.changeset/readme.md'), 'ignored\n');
    writeFileSync(join(root, '.changeset/AGENTS.md'), 'ignored\n');
    git('add', '.');
    git('commit', '-m', 'ignored file');
    assert.equal(check().status, 1);
    writeFileSync(join(root, '.changeset/broken.md'), 'not a changeset\n');
    git('add', '.');
    git('commit', '-m', 'invalid note');
    assert.notEqual(check().status, 0);
    git('rm', '.changeset/broken.md');
    git('commit', '-m', 'remove invalid note');
    writeFileSync(join(root, '.changeset/empty.md'), '---\n---\n');
    git('add', '.');
    git('commit', '-m', 'note');
    assert.equal(check().status, 0);
    writeFileSync(join(root, '.changeset/invalid.md'), 'invalid\n');
    git('add', '.');
    git('commit', '-m', 'invalid alongside empty');
    assert.notEqual(check().status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
