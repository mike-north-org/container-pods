/** Check the release heading contract shared by the checklist and workflow. */
import { readFileSync } from 'node:fs';
import console from 'node:console';
import { pathToFileURL } from 'node:url';
import process from 'node:process';

/** A release has its own exact level-two heading, including any prerelease suffix. */
export function hasRelease(text, version) {
  return text.split(/\r?\n/).some((line) => line.trimEnd() === `## ${version}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const version = process.argv[2];
  if (!version || !hasRelease(readFileSync('CHANGELOG.md', 'utf8'), version)) {
    console.error(`Missing changelog heading for ${version ?? '(no version)'}`);
    process.exitCode = 1;
  }
}
