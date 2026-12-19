/** Check the release heading contract shared by the checklist and workflow. */
import { readFileSync } from 'node:fs';
import console from 'node:console';
import { pathToFileURL } from 'node:url';
import process from 'node:process';
import MarkdownIt from 'markdown-it';

const markdown = new MarkdownIt('commonmark');

/** LF-only release notes have an exact level-two heading, including any prerelease suffix. */
export function hasRelease(text, version) {
  if (text.includes('\r')) return false;
  const lines = text.split('\n');
  let section = false;
  let list = false;
  for (const token of markdown.parse(text, {})) {
    if (token.type === 'heading_open' && token.level === 0 && ['h1', 'h2'].includes(token.tag)) {
      if (section) return false;
      const line = lines[token.map?.[0]] ?? '';
      section = token.tag === 'h2' && line.replace(/^ {0,3}/, '').trimEnd() === `## ${version}`;
    } else if (section && token.type === 'bullet_list_open' && token.level === 0) {
      list = true;
    } else if (token.type === 'bullet_list_close' && token.level === 0) {
      list = false;
    } else if (section && list && token.type === 'inline') {
      if (
        token.children?.some(
          (child) => ['text', 'code_inline'].includes(child.type) && child.content.trim(),
        )
      )
        return true;
    }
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
