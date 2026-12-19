/** Check that local Markdown links point to files in the working tree. */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import process from 'node:process';
import MarkdownIt from 'markdown-it';

/** Check file targets relative to the Markdown file; external URLs and anchors are excluded. */
export function validateLocalLinks(markdown, file) {
  const tokens = new MarkdownIt().parse(markdown, {});
  for (const token of tokens.flatMap((item) => item.children ?? [])) {
    if (token.type !== 'link_open' && token.type !== 'image') continue;
    const href = token.attrGet(token.type === 'image' ? 'src' : 'href');
    if (!href || href.startsWith('#') || href.startsWith('/') || /^[a-z][a-z\d+.-]*:/i.test(href))
      continue;
    const path = decodeURIComponent(href.split(/[?#]/, 1)[0]);
    if (path && !existsSync(resolve(dirname(file), path)))
      throw new Error(`${file}: missing ${href}`);
  }
}

/** Find Markdown files under the repository's documentation directory. */
function markdownFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory()
      ? markdownFiles(path)
      : entry.isFile() && path.endsWith('.md')
        ? [path]
        : [];
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = resolve(import.meta.dirname, '..');
  for (const file of [
    join(root, 'README.md'),
    join(root, 'CHANGELOG.md'),
    ...markdownFiles(join(root, 'docs')),
  ])
    validateLocalLinks(readFileSync(file, 'utf8'), file);
}
