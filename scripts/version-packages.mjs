/** Generate the release tree while keeping the npm lockfile and stable pins aligned. */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import process from 'node:process';
import { updatePins } from './version-pins.mjs';

const previousVersion = JSON.parse(readFileSync('package.json', 'utf8')).version;
execFileSync(
  process.execPath,
  [
    process.env.CHANGESETS_CLI ?? 'node_modules/@changesets/cli/bin.js',
    'version',
    '--allow-no-changes',
  ],
  { stdio: 'inherit' },
);
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
if (lock.version !== version || lock.packages[''].version !== version) {
  lock.version = version;
  lock.packages[''].version = version;
  writeFileSync('package-lock.json', `${JSON.stringify(lock, null, 2)}\n`);
}
if (version !== previousVersion) {
  for (const file of ['README.md', 'examples/bare/quickstart.sh', 'examples/lxd/quickstart.sh']) {
    const before = readFileSync(file, 'utf8');
    const after = updatePins(before, version);
    if (before !== after) {
      writeFileSync(file, after);
      if (file.endsWith('/quickstart.sh')) chmodSync(file, 0o644);
    }
  }
}
