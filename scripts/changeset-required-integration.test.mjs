/** Exercise the pull request check against actual added and modified files. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, cpSync, symlinkSync } from 'node:fs';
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
    writeFileSync(join(root, '.git/info/exclude'), 'node_modules\n');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    const manifest = {
      name: 'container-pods',
      version: '0.0.0',
      scripts: { 'version-packages': 'node scripts/version-packages.mjs' },
    };
    const writeManifest = (extra = {}) =>
      writeFileSync(join(root, 'package.json'), JSON.stringify({ ...manifest, ...extra }));
    writeManifest();
    mkdirSync(join(root, 'scripts'));
    for (const file of ['version-packages.mjs', 'version-pins.mjs'])
      cpSync(resolve('scripts', file), join(root, 'scripts', file));
    for (const file of ['README.md', 'examples/bare/quickstart.sh', 'examples/lxd/quickstart.sh'])
      cpSync(resolve(file), join(root, file), { recursive: true });
    writeFileSync(
      join(root, 'package-lock.json'),
      '{"version":"0.0.0","packages":{"":{"version":"0.0.0"}}}',
    );
    writeFileSync(join(root, 'CHANGELOG.md'), '# Changelog\n');
    mkdirSync(join(root, '.changeset'));
    writeFileSync(join(root, '.changeset/config.json'), '{}');
    writeFileSync(join(root, '.changeset/existing.md'), '---\n---\n');
    git('add', '.');
    git('commit', '-m', 'base');
    symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
    git('switch', '-c', 'feature');
    writeFileSync(
      join(root, 'package-lock.json'),
      '{"version":"0.0.0","packages":{"":{"version":"0.0.0"}},"lockfileVersion":3}',
    );
    git('add', '.');
    git('commit', '-m', 'lockfile');
    const initial = check();
    assert.equal(initial.status, 0, initial.stderr.toString());
    writeManifest({ os: ['linux'] });
    git('add', '.');
    git('commit', '-m', 'published files');
    assert.equal(check().status, 1);
    writeFileSync(join(root, '.changeset/typo.md'), "---\n'container-podss': patch\n---\n\nNote\n");
    git('add', '.');
    git('commit', '-m', 'unknown package');
    assert.notEqual(check().status, 0);
    git('rm', '.changeset/typo.md');
    git('commit', '-m', 'remove unknown package');
    writeManifest({ type: 'module' });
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
    writeFileSync(join(root, '.changeset/NOTES.md'), '---\n---\n');
    git('add', '.');
    git('commit', '-m', 'ignored file');
    assert.equal(check().status, 1);
    git('rm', '.changeset/readme.md');
    writeFileSync(
      join(root, '.changeset/feature.md'),
      "---\n'container-pods': patch\n---\n\nFeature\n",
    );
    git('add', '.');
    git('commit', '-m', 'valid note alongside invalid name');
    const naming = check();
    assert.notEqual(naming.status, 0);
    assert.match(naming.stderr.toString(), /lowercase letters, digits and hyphens/);
    assert.match(naming.stderr.toString(), /NOTES\.md/);
    git('rm', '.changeset/NOTES.md', '.changeset/feature.md');
    git('commit', '-m', 'remove invalid names');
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
    const baseSha = git('rev-parse', 'main').toString().trim();
    git('checkout', '--detach');
    git('branch', '-D', 'main');
    const detached = spawnSync(
      process.execPath,
      [resolve('scripts/changeset-required.mjs'), baseSha],
      { cwd: root },
    );
    assert.equal(detached.status, 0, detached.stderr.toString());
    const shallow = join(tmpdir(), `changeset-shallow-${process.pid}`);
    try {
      execFileSync('git', ['clone', '--depth=2', `file://${root}`, shallow], { stdio: 'pipe' });
      execFileSync('git', ['fetch', '--unshallow'], { cwd: shallow, stdio: 'pipe' });
      execFileSync('git', ['checkout', '--detach'], { cwd: shallow, stdio: 'pipe' });
      symlinkSync(resolve('node_modules'), join(shallow, 'node_modules'), 'dir');
      const result = spawnSync(
        process.execPath,
        [resolve('scripts/changeset-required.mjs'), baseSha],
        { cwd: shallow },
      );
      assert.equal(result.status, 0, result.stderr.toString());
    } finally {
      rmSync(shallow, { recursive: true, force: true });
    }
    git('branch', 'main', baseSha);
    git('checkout', 'feature');
    writeFileSync(
      join(root, '.changeset/release.md'),
      "---\n'container-pods': patch\n---\n\nRelease note\n",
    );
    writeFileSync(
      join(root, '.changeset/config.json'),
      '{"changelog":"missing-formatter-package"}',
    );
    git('add', '.');
    git('commit', '-m', 'unavailable formatter');
    assert.notEqual(check().status, 0);
    writeFileSync(join(root, '.changeset/invalid.md'), 'invalid\n');
    git('add', '.');
    git('commit', '-m', 'invalid alongside empty');
    assert.notEqual(check().status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
