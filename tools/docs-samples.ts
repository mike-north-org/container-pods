/** Check documentation fences and links against the published API and repository tree. */
import {
  cpSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { dirname, relative, resolve, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import MarkdownIt from 'markdown-it';
import GithubSlugger from 'github-slugger';
import ts from 'typescript';

/** A standalone example and the location of its opening fence. */
export interface Sample {
  source: string;
  file: string;
  line: number;
  tsx?: boolean;
}
const markdown = new MarkdownIt({ html: true, linkify: false });
markdown.normalizeLink = (url) => url;
markdown.validateLink = () => true;

/** Extract explicitly classified fences; unsupported languages cannot evade checking. */
export function extractTypeScript(text: string, file: string): Sample[] {
  return markdown.parse(text, {}).flatMap((token) => {
    if (token.type === 'code_block')
      throw new Error(`${file}:${String((token.map?.[0] ?? 0) + 1)}: unclassified indented code`);
    if (token.type !== 'fence') return [];
    const language = token.info.trim().split(/\s+/)[0];
    const line = (token.map?.[0] ?? 0) + 1;
    const last = text.split('\n')[(token.map?.[1] ?? 0) - 1] ?? '';
    const closing = last.replace(/^(?: {0,3}>[ \t]?)+/, '').trim();
    if (!new RegExp(`^${token.markup.charAt(0)}{${String(token.markup.length)},}$`).test(closing))
      throw new Error(`${file}:${String(line)}: unclosed fence`);
    if (!language) throw new Error(`${file}:${String(line)}: missing fence language`);
    if (language === 'ts' || language === 'typescript' || language === 'tsx')
      return [{ source: token.content, file, line, ...(language === 'tsx' ? { tsx: true } : {}) }];
    if (!['sh', 'text', 'bash', 'json', 'yaml'].includes(language))
      throw new Error(`${file}:${String(line)}: unsupported fence language ${language}`);
    return [];
  });
}

/** Collect supported inline and angle destinations, rejecting unchecked link forms. */
export function relativeLinks(text: string): string[] {
  const env = {};
  const tokens = markdown.parse(text, env);
  if (Object.keys((env as { references?: Record<string, unknown> }).references ?? {}).length)
    throw new Error('Reference links are unsupported; rewrite as inline links');
  let depth = 0;
  return tokens.flatMap((token) => {
    const raw: string[] = [];
    if (token.type === 'inline') {
      const source = token.content;
      if (
        (token.children ?? []).some(
          (child) => child.type === 'link_open' || child.type === 'image',
        ) &&
        /\\|&(?:#[a-z\d]+|[a-z][a-z\d]+);/i.test(source)
      )
        throw new Error('Link source contains escapes or entities; rewrite without them');
      const starts = /\]\(\s*|<(?=[a-z][a-z\d+.-]*:)/gi;
      for (const match of source.matchAll(starts)) {
        const start = match.index + match[0].length;
        if (match[0].startsWith('<')) {
          const end = source.indexOf('>', start);
          if (end >= 0) raw.push(source.slice(start, end));
        } else {
          const parsed = markdown.helpers.parseLinkDestination(source, start, source.length);
          if (parsed.ok) {
            let literal = source.slice(start, parsed.pos);
            if (literal.startsWith('<') && literal.endsWith('>')) literal = literal.slice(1, -1);
            raw.push(literal);
          }
        }
      }
    }
    return [token, ...(token.children ?? [])].flatMap((child) => {
      if (child.type === 'html_inline' || child.type === 'html_block')
        throw new Error('Raw HTML is unsupported; rewrite as Markdown');
      if (child.type === 'link_close') depth--;
      if (
        (child.type === 'text' &&
          depth === 0 &&
          (markdown.linkify.test(child.content) || /\bwww\.[a-z0-9]/i.test(child.content))) ||
        (child.type === 'text' && depth === 0 && /\b[a-z][a-z\d+.-]*:[^\s]+/i.test(child.content))
      )
        throw new Error(
          'Bare autolink is unsupported; rewrite as an inline link or HTTPS angle autolink',
        );
      if (child.type === 'link_open') depth++;
      if (child.type !== 'link_open' && child.type !== 'image') return [];
      const href = child.attrGet(child.type === 'image' ? 'src' : 'href');
      if (typeof href === 'string' && raw.shift() !== href)
        throw new Error(
          'Link destination differs from source; rewrite without escapes or entities',
        );
      return typeof href === 'string' ? [href] : [];
    });
  });
}

/** Compile in a temporary consumer with only the package exposed through its export map. */
export function checkSamples(samples: Sample[]): readonly ts.Diagnostic[] {
  const directory = mkdtempSync(resolve(tmpdir(), 'container-pods-docs-'));
  try {
    const modules = resolve(directory, 'node_modules');
    mkdirSync(modules);
    const packageDir = resolve(modules, 'container-pods');
    mkdirSync(packageDir);
    cpSync(resolve('package.json'), resolve(packageDir, 'package.json'));
    cpSync(resolve('dist'), resolve(packageDir, 'dist'), { recursive: true });
    symlinkSync(resolve('node_modules/@types'), resolve(modules, '@types'), 'dir');
    writeFileSync(resolve(directory, 'package.json'), '{"type":"module"}');
    const files = samples.map((sample, index) => {
      const file = resolve(directory, `sample-${String(index)}.${sample.tsx ? 'tsx' : 'ts'}`);
      writeFileSync(file, sample.source);
      return file;
    });
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: ['node'],
      jsx: ts.JsxEmit.Preserve,
    };
    const host = ts.createCompilerHost(options);
    host.resolveModuleNameLiterals = (
      names,
      containingFile,
      _redirect,
      compilerOptions,
      sourceFile,
    ) =>
      names.map((literal) => {
        const name = literal.text;
        if (
          files.includes(containingFile) &&
          !name.startsWith('node:') &&
          name !== 'container-pods' &&
          !name.startsWith('container-pods/')
        )
          return { resolvedModule: undefined };
        return ts.resolveModuleName(
          name,
          containingFile,
          compilerOptions,
          host,
          undefined,
          undefined,
          ts.getModeForUsageLocation(sourceFile, literal, compilerOptions),
        );
      });
    const diagnostics = [...ts.getPreEmitDiagnostics(ts.createProgram(files, options, host))];
    samples.forEach((sample) => {
      const parsed = ts.createSourceFile(sample.file, sample.source, ts.ScriptTarget.Latest, true);
      let forbidden = ts.preProcessFile(sample.source).referencedFiles.length > 0;
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && (node.text === 'require' || node.text === 'createRequire'))
          forbidden = true;
        ts.forEachChild(node, visit);
      };
      visit(parsed);
      if (forbidden)
        diagnostics.push({
          category: ts.DiagnosticCategory.Error,
          code: 90001,
          file: undefined,
          start: undefined,
          length: undefined,
          messageText: `${sample.file}:${String(sample.line)}: path references and require-style loading are forbidden`,
        });
    });
    return diagnostics.map((diagnostic) => {
      const index = files.indexOf(diagnostic.file?.fileName ?? '');
      const sample = samples[index];
      if (!sample || !diagnostic.file) return diagnostic;
      const location = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
      return {
        ...diagnostic,
        messageText: `${sample.file}:${String(sample.line + location.line + 1)}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`,
      };
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Discover nested reference pages. */
function pages(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    return entry.isDirectory() ? pages(path) : entry.name.endsWith('.md') ? [path] : [];
  });
}

/** Heading slugs follow GitHub's duplicate numbering. */
function anchors(text: string): Set<string> {
  const tokens = markdown.parse(text, {});
  const slugger = new GithubSlugger();
  const result = new Set<string>();
  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index]?.type === 'heading_open') {
      const title = tokens[index + 1];
      const value = (title?.children ?? [])
        .map((child) =>
          child.type === 'text' || child.type === 'code_inline'
            ? child.content
            : child.type === 'image'
              ? child.content
              : '',
        )
        .join('');
      result.add(slugger.slug(value));
    }
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(process.argv[2] ?? '.');
  const tracked = new Set(
    execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached'], { encoding: 'utf8' })
      .split('\0')
      .filter(Boolean),
  );
  const files = [
    ...readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => resolve(root, entry.name)),
    ...pages(resolve(root, 'docs')),
  ];
  const seen = new Set<string>();
  const samples: Sample[] = [];
  let failed = false;
  for (const file of files) {
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    samples.push(...extractTypeScript(text, file));
    for (const link of relativeLinks(text)) {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(link)) {
        try {
          const url = new URL(link);
          if (url.protocol !== 'https:' || url.href !== link) throw new Error('Expected https');
        } catch {
          console.error(`${file}: invalid external link ${link}`);
          failed = true;
        }
        continue;
      }
      const separator = link.indexOf('#');
      const pathPart = separator < 0 ? link : link.slice(0, separator);
      const fragment = separator < 0 ? '' : link.slice(separator + 1);
      if (/\\|%2f|%5c/i.test(pathPart)) {
        console.error(`${file}: unsupported path separator ${link}`);
        failed = true;
        continue;
      }
      const target = decodeURIComponent(pathPart.split('?')[0] ?? '');
      const resolved = target
        ? target.startsWith('/')
          ? resolve(root, `.${target}`)
          : resolve(dirname(file), target)
        : file;
      let regular = false;
      try {
        const real = realpathSync(resolved);
        const fromRoot = relative(realpathSync(root), real);
        regular =
          tracked.has(relative(root, resolved).split('\\').join('/')) &&
          !isAbsolute(fromRoot) &&
          fromRoot !== '..' &&
          !fromRoot.startsWith('../') &&
          statSync(real).isFile();
      } catch {
        /* Missing targets fail below. */
      }
      if (!regular) {
        console.error(`${file}: missing link ${link}`);
        failed = true;
      }
      if (
        regular &&
        fragment &&
        (!resolved.endsWith('.md') ||
          !anchors(readFileSync(resolved, 'utf8')).has(decodeURIComponent(fragment)))
      ) {
        console.error(`${file}: missing anchor ${link}`);
        failed = true;
      }
      if (regular && resolved.endsWith('.md') && !seen.has(resolved)) files.push(resolved);
    }
  }
  if (!samples.length) throw new Error('No TypeScript documentation samples found');
  const diagnostics = checkSamples(samples);
  for (const diagnostic of diagnostics)
    console.error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  if (failed || diagnostics.length) process.exitCode = 1;
  else console.log(`Typechecked ${String(samples.length)} documentation samples and checked links`);
}
