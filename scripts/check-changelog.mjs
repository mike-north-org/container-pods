/** Check the release heading contract shared by the checklist and workflow. */
import { readFileSync } from 'node:fs';
import console from 'node:console';
import { pathToFileURL } from 'node:url';
import process from 'node:process';

/** A release has its own exact level-two heading, including any prerelease suffix. */
export function hasRelease(text, version) {
  let fence = '';
  let comment = false;
  let section = false;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw;
    if (comment) {
      const end = line.indexOf('-->');
      if (end < 0) continue;
      line = line.slice(end + 3);
      comment = false;
    }
    line = line.replace(/<!--.*?-->/g, '');
    const start = line.indexOf('<!--');
    if (start >= 0) {
      line = line.slice(0, start);
      comment = true;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = '';
      continue;
    }
    if (fence) continue;
    if (/^#{1,2}(?:\s|$)/.test(line)) {
      if (section) return false;
      section = line.trimEnd() === `## ${version}`;
    } else if (section && /^[-*] \S/.test(line)) return true;
  }
  return false;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const version = process.argv[2];
  if (!version || !hasRelease(readFileSync('CHANGELOG.md', 'utf8'), version)) {
    console.error(`Missing changelog heading for ${version ?? '(no version)'}`);
    process.exitCode = 1;
  }
}
