/** Decide whether published behavior needs an accompanying release note. */
import { isDeepStrictEqual } from 'node:util';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import console from 'node:console';
import { readChangesets } from '@changesets/read';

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
    (file) => /^\.changeset\/[^/]+\.md$/.test(file) && file !== '.changeset/README.md',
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
  const notes = await readChangesets(process.cwd());
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL('../node_modules/@changesets/cli/bin.js', import.meta.url)),
      'status',
      '--allow-no-changes',
    ],
    { stdio: 'pipe' },
  );
  const validAdded = added.filter((file) =>
    notes.some((note) => `.changeset/${note.id}.md` === file),
  );
  if (requiresChangeset(names(false), publishedManifestChanged(before, after), false, validAdded)) {
    console.error('Published changes require an added changeset.');
    process.exitCode = 1;
  }
}
