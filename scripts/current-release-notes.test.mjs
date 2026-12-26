/** Preserve the initial release inventory while its changesets are pending. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import process from 'node:process';

test('the initial release inventory survives in pending notes or the changelog', () => {
  const changelog = readFileSync('CHANGELOG.md', 'utf8');
  const readOptional = (file) => {
    try {
      return readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return '';
      throw error;
    }
  };
  const notes =
    changelog +
    readOptional('.changeset/initial-release.md') +
    readOptional('.changeset/docker-templates.md') +
    readOptional('.changeset/pre/initial-release.md') +
    readOptional('.changeset/pre/docker-templates.md');
  for (const expected of [
    'Report missing and damaged bare pods',
    'Recognize macOS bare pod processes',
    'Before upgrading from a development build',
    'Manage workspace lifecycles',
    'Docker Engine driver and node probe',
    'Configure supported settings',
    'Supply creation metadata',
    'LXD creation configuration and metadata keys',
    'Refuse ordinary bare workspace removal',
    'Launch supported devcontainer configurations',
    'Bootstrap local LXD installations',
    'Stream LXD command output',
    'Launch and observe systemd transient services',
    'Consume collector reports',
    'Run published conformance cases',
  ])
    assert.ok(notes.includes(expected), expected);
});

test('live pending notes generate the candidate with synchronized lockfile', () => {
  const root = mkdtempSync(join(tmpdir(), 'live-release-'));
  try {
    for (const file of [
      'package.json',
      'package-lock.json',
      'CHANGELOG.md',
      '.changeset',
      'README.md',
      'examples/bare/quickstart.sh',
      'examples/lxd/quickstart.sh',
      'scripts',
    ]) {
      cpSync(resolve(file), join(root, file), { recursive: true });
    }
    execFileSync('npm', ['run', 'version-packages'], {
      cwd: root,
      env: { ...process.env, CHANGESETS_CLI: resolve('node_modules/@changesets/cli/bin.js') },
    });
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
    assert.equal(lock.version, manifest.version);
    assert.equal(lock.packages[''].version, manifest.version);
    assert.ok(readFileSync(join(root, 'CHANGELOG.md'), 'utf8').includes(`## ${manifest.version}`));
    const generated = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
    for (const expected of [
      'Report missing and damaged bare pods',
      'Docker Engine driver and node probe',
      'Run published conformance cases',
    ]) {
      assert.ok(generated.includes(expected), expected);
    }
    execFileSync('npm', ['run', 'version-packages'], {
      cwd: root,
      env: { ...process.env, CHANGESETS_CLI: resolve('node_modules/@changesets/cli/bin.js') },
    });
    assert.equal(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), generated);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
