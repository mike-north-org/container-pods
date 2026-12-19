/** Validate the tag, release visibility, and version written by npm. */
import { readFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import process from 'node:process';

/** Canonical SemVer without build metadata; prerelease visibility must agree. */
export function releaseVersion(tag, prerelease) {
  const match =
    /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(
      tag,
    );
  if (
    !match ||
    match[4]?.split('.').some((id) => /^0\d+$/.test(id)) ||
    Boolean(match[4]) !== prerelease
  )
    throw new Error('Invalid tag or prerelease status');
  return { version: tag.slice(1), distTag: prerelease ? 'next' : 'latest' };
}

/** Refuse npm normalization or any other manifest version change. */
export function verifyManifest(actual, expected) {
  if (actual !== expected) throw new Error('Manifest version differs from tag');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { version, distTag } = releaseVersion(
    process.env.TAG ?? '',
    process.env.PRERELEASE === 'true',
  );
  if (process.argv[2] === 'verify')
    verifyManifest(JSON.parse(readFileSync('package.json', 'utf8')).version, version);
  else appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\ndist-tag=${distTag}\n`);
}
