import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import process from 'node:process';

test('candidate notes are retained, repeat versioning is inert, and exit produces stable', () => {
  const root = mkdtempSync(join(tmpdir(), 'changeset-version-'));
  try {
    for (const file of ['package.json', 'package-lock.json']) {
      cpSync(resolve(file), join(root, file), { recursive: true });
    }
    cpSync(resolve('scripts/fixtures/changeset-version/.changeset'), join(root, '.changeset'), {
      recursive: true,
    });
    for (const file of ['README.md', 'examples/bare/quickstart.sh', 'examples/lxd/quickstart.sh']) {
      cpSync(resolve(file), join(root, file), { recursive: true });
    }
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    manifest.version = '0.0.0';
    writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
    writeFileSync(join(root, 'CHANGELOG.md'), '# Changelog\n');
    const cli = resolve('node_modules/@changesets/cli/bin.js');
    const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd: root });
    const read = (file) => readFileSync(join(root, file), 'utf8');
    const snapshot = (directory = '') =>
      readdirSync(join(root, directory), { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))
        .flatMap((entry) => {
          const file = join(directory, entry.name);
          return entry.isDirectory() ? snapshot(file) : [[file, read(file)]];
        });
    const notes = read('.changeset/initial-release.md');
    run('version');
    assert.equal(JSON.parse(read('package.json')).version, '0.1.0-rc.0');
    assert.match(read('CHANGELOG.md'), /## 0\.1\.0-rc\.0/);
    assert.match(read('CHANGELOG.md'), /Bootstrap local LXD/);
    assert.match(read('CHANGELOG.md'), /Docker beta template planner/);
    for (const line of notes.split('\n')) {
      if (line.startsWith('- ')) assert.ok(read('CHANGELOG.md').includes(line.slice(2)));
    }
    const before = snapshot();
    run('version');
    assert.deepEqual(snapshot(), before);
    run('pre', 'exit');
    run('version');
    assert.equal(JSON.parse(read('package.json')).version, '0.1.0');
    assert.match(read('CHANGELOG.md'), /## 0\.1\.0\n/);
    for (const file of ['README.md', 'examples/bare/quickstart.sh', 'examples/lxd/quickstart.sh']) {
      writeFileSync(join(root, file), read(file).replaceAll('0.1.0', '0.0.1'));
    }
    execFileSync(process.execPath, [resolve('scripts/version-pins.mjs')], { cwd: root });
    assert.match(read('README.md'), /container-pods@0\.1\.0/);
    assert.match(read('README.md'), /--branch v0\.1\.0/);
    for (const file of ['examples/bare/quickstart.sh', 'examples/lxd/quickstart.sh']) {
      assert.match(read(file), /--branch v0\.1\.0/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
