import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { hasRelease } from './check-changelog.mjs';

test('candidate notes are retained, repeat versioning is inert, and exit produces stable', () => {
  const root = mkdtempSync(join(tmpdir(), 'changeset-version-'));
  try {
    for (const file of ['package.json', 'package-lock.json']) {
      cpSync(resolve(file), join(root, file), { recursive: true });
    }
    cpSync(resolve('.changeset'), join(root, '.changeset'), {
      recursive: true,
    });
    for (const entry of readdirSync(join(root, '.changeset'))) {
      if (entry !== 'config.json')
        rmSync(join(root, '.changeset', entry), { recursive: true, force: true });
    }
    for (const file of ['README.md', 'examples/bare/quickstart.sh', 'examples/lxd/quickstart.sh']) {
      cpSync(resolve(file), join(root, file), { recursive: true });
    }
    cpSync(resolve('scripts'), join(root, 'scripts'), { recursive: true });
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    manifest.version = '0.0.0';
    writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
    writeFileSync(join(root, 'CHANGELOG.md'), '# Changelog\n');
    const cli = resolve('node_modules/@changesets/cli/bin.js');
    const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd: root });
    const version = (quiet = false) =>
      execFileSync('npm', ['run', 'version-packages'], {
        cwd: root,
        env: { ...process.env, CHANGESETS_CLI: cli },
        ...(quiet ? { stdio: 'pipe' } : {}),
      });
    const read = (file) => readFileSync(join(root, file), 'utf8');
    const snapshot = (directory = '') =>
      readdirSync(join(root, directory), { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))
        .flatMap((entry) => {
          const file = join(directory, entry.name);
          return entry.isDirectory() ? snapshot(file) : [[file, read(file)]];
        });
    const emptyReadme = read('README.md');
    version();
    assert.equal(read('README.md'), emptyReadme);
    writeFileSync(join(root, '.changeset/pre.json'), '{"mode":"pre","tag":"rc"}\n');
    writeFileSync(
      join(root, '.changeset/synthetic.md'),
      "---\n'container-pods': minor\n---\n\nSynthetic release note.\n",
    );
    version();
    assert.equal(JSON.parse(read('package.json')).version, '0.1.0-rc.0');
    assert.equal(JSON.parse(read('package-lock.json')).version, '0.1.0-rc.0');
    assert.equal(JSON.parse(read('package-lock.json')).packages[''].version, '0.1.0-rc.0');
    assert.match(read('CHANGELOG.md'), /## 0\.1\.0-rc\.0/);
    assert.equal(hasRelease(read('CHANGELOG.md'), '0.1.0-rc.0'), true);
    assert.match(read('CHANGELOG.md'), /Synthetic release note/);
    assert.ok(readdirSync(join(root, '.changeset/pre')).includes('synthetic.md'));
    const before = snapshot();
    version();
    assert.deepEqual(snapshot(), before);
    run('pre', 'exit');
    for (const file of ['README.md', 'examples/bare/quickstart.sh', 'examples/lxd/quickstart.sh']) {
      writeFileSync(join(root, file), read(file).replaceAll('0.1.0', '0.0.1'));
    }
    version();
    assert.equal(JSON.parse(read('package.json')).version, '0.1.0');
    assert.equal(JSON.parse(read('package-lock.json')).version, '0.1.0');
    assert.equal(JSON.parse(read('package-lock.json')).packages[''].version, '0.1.0');
    assert.match(read('CHANGELOG.md'), /## 0\.1\.0\n/);
    assert.equal(hasRelease(read('CHANGELOG.md'), '0.1.0'), true);
    assert.match(read('README.md'), /container-pods@0\.1\.0/);
    assert.match(read('README.md'), /--branch v0\.1\.0/);
    for (const file of ['examples/bare/quickstart.sh', 'examples/lxd/quickstart.sh']) {
      assert.match(read(file), /--branch v0\.1\.0/);
      assert.notEqual(statSync(join(root, file)).mode & 0o111, 0);
    }
    version();
    const stable = snapshot();
    version();
    assert.deepEqual(snapshot(), stable);
    writeFileSync(join(root, '.changeset/broken.md'), 'not a changeset\n');
    assert.throws(() => version(true));
    rmSync(join(root, '.changeset/broken.md'));
    writeFileSync(join(root, '.changeset/config.json'), '{invalid');
    assert.throws(() => version(true));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
