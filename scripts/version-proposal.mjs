/** Reconcile a generated release tree against the version proposal branch. */
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { isDeepStrictEqual } from 'node:util';
import { isChangesetNote } from './changeset-note.mjs';

const [base, tree] = process.argv.slice(2);
if (!base || !tree) throw new Error('Expected generated base and tree');
const run = (command, ...args) => execFileSync(command, args, { encoding: 'utf8' }).trim();
const allowed = new Set([
  'CHANGELOG.md',
  'package.json',
  'package-lock.json',
  'README.md',
  'examples/bare/quickstart.sh',
  'examples/lxd/quickstart.sh',
]);
const changed = run(
  'git',
  'diff-tree',
  '--no-renames',
  '--no-commit-id',
  '--name-only',
  '-r',
  '-z',
  base,
  tree,
)
  .split('\0')
  .filter(Boolean);
for (const file of changed) {
  if (!allowed.has(file) && !/^\.changeset\/(?:pre\.json|(?:[^/]+\/)*[^/]+\.md)$/.test(file))
    throw new Error(`Unexpected generated path: ${file}`);
  const entry = run('git', 'ls-tree', '-z', tree, '--', file);
  const original = run('git', 'ls-tree', '-z', base, '--', file);
  const mode = (line) => (line ? line.split(' ')[0] : '');
  if (!entry && file !== '.changeset/pre.json' && !isChangesetNote(file))
    throw new Error(
      `Required release file deleted: ${file}; changeset note names must use lowercase letters, digits and hyphens, excluding readme`,
    );
  if (
    entry &&
    (!['100644', '100755'].includes(mode(entry)) ||
      (original ? mode(entry) !== mode(original) : mode(entry) !== '100644'))
  )
    throw new Error(`Unexpected generated file mode: ${file}`);
  if (file === 'package.json' || file === 'package-lock.json') {
    const before = JSON.parse(run('git', 'show', `${base}:${file}`));
    const after = JSON.parse(run('git', 'show', `${tree}:${file}`));
    delete before.version;
    delete after.version;
    if (file === 'package-lock.json') {
      delete before.packages[''].version;
      delete after.packages[''].version;
    }
    if (!isDeepStrictEqual(before, after)) throw new Error(`Unexpected manifest change: ${file}`);
  }
}
if (changed.includes('package.json') || changed.includes('package-lock.json')) {
  const manifest = JSON.parse(run('git', 'show', `${tree}:package.json`));
  const lock = JSON.parse(run('git', 'show', `${tree}:package-lock.json`));
  if (manifest.version !== lock.version || manifest.version !== lock.packages[''].version)
    throw new Error('Generated versions disagree');
}
const readMain = () => {
  const value = run('git', 'ls-remote', 'origin', 'refs/heads/main').split(/\s+/)[0];
  if (!value) throw new Error('Remote main is missing');
  return value;
};
const main = readMain();
if (main !== base) process.exit(0);
if (run('git', 'rev-parse', `${base}^{tree}`) === tree) process.exit(0);
const branch = 'refs/heads/changeset-version-packages';
const remote = run('git', 'ls-remote', 'origin', branch).split(/\s+/)[0] || '';
if (remote) run('git', 'fetch', 'origin', remote);
let head = remote;
if (
  !remote ||
  run('git', 'rev-parse', `${remote}^{tree}`) !== tree ||
  run('git', 'rev-parse', `${remote}^`) !== base
) {
  head = run(
    'git',
    '-c',
    'user.name=github-actions[bot]',
    '-c',
    'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    'commit-tree',
    tree,
    '-p',
    base,
    '-m',
    'Version packages',
  );
  if (readMain() !== base) process.exit(0);
  run('git', 'push', `--force-with-lease=${branch}:${remote}`, 'origin', `${head}:${branch}`);
}
if (readMain() !== base) process.exit(0);
const prs = JSON.parse(
  run(
    'gh',
    'pr',
    'list',
    '--state',
    'open',
    '--base',
    'main',
    '--head',
    'changeset-version-packages',
    '--json',
    'number',
  ),
);
if (!Array.isArray(prs)) throw new Error('Invalid pull request response');
if (prs.length === 0)
  run(
    'gh',
    'pr',
    'create',
    '--base',
    'main',
    '--head',
    'changeset-version-packages',
    '--title',
    'Version packages',
    '--body',
    'Update package versions and changelog.',
  );
const listRuns = () =>
  JSON.parse(
    run(
      'gh',
      'run',
      'list',
      '--workflow',
      'ci.yml',
      '--branch',
      'changeset-version-packages',
      '--json',
      'databaseId,headSha,event,status,conclusion',
      '--limit',
      '100',
    ),
  );
const runs = listRuns();
if (!Array.isArray(runs)) throw new Error('Invalid workflow run response');
const coversHead = (entry) =>
  entry.headSha === head &&
  entry.event === 'workflow_dispatch' &&
  !['cancelled', 'timed_out', 'startup_failure'].includes(entry.conclusion);
if (!runs.some(coversHead)) {
  run('gh', 'workflow', 'run', 'ci.yml', '--ref', 'changeset-version-packages');
  const previous = new Set(runs.map((entry) => entry.databaseId));
  let verified = false;
  for (let attempt = 0; attempt < 12; attempt++) {
    const current = listRuns();
    if (!Array.isArray(current)) throw new Error('Invalid workflow run response');
    const created = current.filter(
      (entry) => !previous.has(entry.databaseId) && entry.event === 'workflow_dispatch',
    );
    if (created.some(coversHead)) {
      verified = true;
      break;
    }
    if (created.length) throw new Error('Dispatched CI run targets a different commit');
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  if (!verified) throw new Error('Could not verify dispatched CI run');
}
