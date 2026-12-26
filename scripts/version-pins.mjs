/** Keep consumer install and checkout examples on the same stable release. */
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import process from 'node:process';

/** Prerelease versions do not replace stable documentation pins. */
export function updatePins(text, version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return text;
  return text
    .replace(/container-pods@\d+\.\d+\.\d+/g, `container-pods@${version}`)
    .replace(
      /(git clone --branch v)\d+\.\d+\.\d+(?= https:\/\/github\.com\/mike-north-org\/container-pods\.git)/g,
      `$1${version}`,
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  for (const file of ['README.md', 'examples/bare/quickstart.sh', 'examples/lxd/quickstart.sh']) {
    const before = readFileSync(file, 'utf8');
    const after = updatePins(before, version);
    if (after !== before) writeFileSync(file, after);
  }
}
