/** Decide whether published behavior needs an accompanying release note. */
import { isDeepStrictEqual } from 'node:util';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync, symlinkSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import console from 'node:console';
import { readChangesets } from '@changesets/read';
import { isChangesetNote } from './changeset-note.mjs';

/** Compare the manifest fields that determine the installed runtime contract. */
export function publishedManifestChanged(before, after) {
  const exempt = new Set(['devDependencies', 'scripts']);
  const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
  if (
    [...fields].some(
      (field) => !exempt.has(field) && !isDeepStrictEqual(before[field], after[field]),
    )
  )
    return true;
  return ['preinstall', 'install', 'postinstall', 'prepare'].some(
    (name) => !isDeepStrictEqual(before.scripts?.[name], after.scripts?.[name]),
  );
}

/** Require a new changeset for published changes, except on the version pull request. */
export function requiresChangeset(files, manifestChanged, versionPullRequest, addedFiles = files) {
  if (versionPullRequest) return false;
  const published = files.some(
    (file) =>
      file.startsWith('src/') ||
      file === 'examples/docker.mjs' ||
      file === 'examples/docker/devcontainer.json',
  );
  const hasChangeset = addedFiles.some(
    (file) => !file.startsWith('.changeset/pre/') && isChangesetNote(file),
  );
  return (published || manifestChanged) && !hasChangeset;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = process.argv[2];
  if (!base) throw new Error('Expected a base commit');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
  const mergeBase = git('merge-base', base, 'HEAD').trim();
  const names = (filter) =>
    git('diff', '--name-only', '-z', ...(filter ? ['--diff-filter=A'] : []), mergeBase, 'HEAD')
      .split('\0')
      .filter(Boolean);
  const before = JSON.parse(git('show', `${mergeBase}:package.json`));
  const after = JSON.parse(readFileSync('package.json', 'utf8'));
  const added = names(true);
  for (const file of readdirSync('.changeset')) {
    if (file.endsWith('.md') && file !== 'README.md' && !isChangesetNote(`.changeset/${file}`)) {
      throw new Error(
        `Invalid changeset filename ${file}: use lowercase letters, digits and hyphens, excluding readme; README.md is allowed`,
      );
    }
  }
  const notes = await readChangesets(process.cwd());
  const temp = mkdtempSync(join(tmpdir(), 'changeset-pr-'));
  try {
    const head = git('rev-parse', 'HEAD').trim();
    execFileSync('git', ['clone', '--no-hardlinks', '--no-local', '.', temp], { stdio: 'pipe' });
    execFileSync('git', ['fetch', 'origin', head], { cwd: temp, stdio: 'pipe' });
    execFileSync('git', ['checkout', '--detach', head], { cwd: temp, stdio: 'pipe' });
    symlinkSync(resolve('node_modules'), join(temp, 'node_modules'), 'dir');
    execFileSync('npm', ['run', 'version-packages'], { cwd: temp, stdio: 'inherit' });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  const validAdded = added.filter((file) =>
    notes.some((note) => `.changeset/${note.id}.md` === file),
  );
  if (requiresChangeset(names(false), publishedManifestChanged(before, after), false, validAdded)) {
    console.error(
      'Published changes require an added changeset named with lowercase letters, digits and hyphens, excluding readme.',
    );
    process.exitCode = 1;
  }
}
