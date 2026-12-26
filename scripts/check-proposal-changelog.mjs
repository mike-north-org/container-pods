/** Validate a proposed release section when the current version has one. */
import { readFileSync } from 'node:fs';
import { hasRelease } from './check-changelog.mjs';
import { pathToFileURL } from 'node:url';
import process from 'node:process';

/** Check a version only when its release heading is present. */
export function checkProposalChangelog(changelog, version) {
  if (
    changelog.split('\n').some((line) => line.trim() === `## ${version}`) &&
    !hasRelease(changelog, version)
  ) {
    throw new Error(`Invalid changelog section for ${version}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
  checkProposalChangelog(readFileSync('CHANGELOG.md', 'utf8'), version);
}
