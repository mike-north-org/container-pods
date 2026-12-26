/** Reconcile a generated release tree against the version proposal branch. */
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { setTimeout } from 'node:timers';

const [base, tree] = process.argv.slice(2);
if (!base || !tree) throw new Error('Expected generated base and tree');
const run = (command, ...args) => execFileSync(command, args, { encoding: 'utf8' }).trim();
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
      'databaseId,headSha,event',
      '--limit',
      '100',
    ),
  );
const runs = listRuns();
if (!Array.isArray(runs)) throw new Error('Invalid workflow run response');
if (!runs.some((entry) => entry.headSha === head && entry.event === 'workflow_dispatch')) {
  run('gh', 'workflow', 'run', 'ci.yml', '--ref', 'changeset-version-packages');
  const previous = new Set(runs.map((entry) => entry.databaseId));
  let verified = false;
  for (let attempt = 0; attempt < 12; attempt++) {
    const current = listRuns();
    if (!Array.isArray(current)) throw new Error('Invalid workflow run response');
    const created = current.filter(
      (entry) => !previous.has(entry.databaseId) && entry.event === 'workflow_dispatch',
    );
    if (created.some((entry) => entry.headSha === head)) {
      verified = true;
      break;
    }
    if (created.length) throw new Error('Dispatched CI run targets a different commit');
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  if (!verified) throw new Error('Could not verify dispatched CI run');
}
