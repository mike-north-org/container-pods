/** Enumerate tracked Markdown without allowing lychee to expand path globs. */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import process from 'node:process';

/** Reject names that cannot be represented safely in lychee's input list. */
export function validateMarkdownPaths(paths) {
  for (const path of paths) {
    if (
      /[\r\n]/.test(path) ||
      ['[', ']', '*', '?', '{', '}'].some((character) => path.includes(character))
    )
      throw new Error(`Markdown path contains a glob character or newline; rename: ${path}`);
  }
}

/** Return the exact tracked Markdown input set for the current checkout. */
export function markdownFiles(root) {
  const paths = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--', '*.md'], {
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  validateMarkdownPaths(paths);
  return paths.map((path) => `./${path}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const output = process.argv[2];
  if (!output) throw new Error('Missing list path');
  writeFileSync(output, markdownFiles(process.cwd()).join('\n') + '\n');
}
