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
import { dirname, relative, resolve, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import MarkdownIt from 'markdown-it';
import GithubSlugger from 'github-slugger';
import { Parser } from 'htmlparser2';
import ts from 'typescript';

/** A standalone example and the location of its opening fence. */
export interface Sample {
  source: string;
  file: string;
  line: number;
  tsx?: boolean;
}
const markdown = new MarkdownIt({ html: true, linkify: true });

/** Read element attributes from HTML tokens without interpreting comments as tags. */
function htmlAttributes(text: string): { links: string[]; anchors: string[] } {
  const links: string[] = [];
  const anchors: string[] = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      if (attrs.id) anchors.push(attrs.id);
      if (name === 'a' && attrs.name) anchors.push(attrs.name);
      if (name === 'a' && attrs.href !== undefined) links.push(attrs.href);
      if (name === 'img' && attrs.src !== undefined) links.push(attrs.src);
    },
  });
  parser.end(text);
  return { links, anchors };
}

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

/** Find relative Markdown link destinations, including reference-style links. */
export function relativeLinks(text: string): string[] {
  return markdown.parse(text, {}).flatMap((token) =>
    [token, ...(token.children ?? [])].flatMap((child) => {
      if (child.type === 'html_inline' || child.type === 'html_block')
        return htmlAttributes(child.content).links;
      if (child.type !== 'link_open' && child.type !== 'image') return [];
      const href = child.attrGet(child.type === 'image' ? 'src' : 'href');
      return typeof href === 'string' ? [href] : [];
    }),
  );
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

/** Heading slugs follow GitHub's duplicate numbering; explicit HTML IDs are also anchors. */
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
    const token = tokens[index];
    for (const item of [token, ...(token?.children ?? [])]) {
      if (item && (item.type === 'html_inline' || item.type === 'html_block')) {
        for (const anchor of htmlAttributes(item.content).anchors) result.add(anchor);
      }
    }
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(process.argv[2] ?? '.');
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
          if (!/^https:\/\/[^/\s?#]+/i.test(link) || url.protocol !== 'https:' || !url.hostname)
            throw new Error('Expected https');
        } catch {
          console.error(`${file}: invalid external link ${link}`);
          failed = true;
        }
        continue;
      }
      const separator = link.indexOf('#');
      const pathPart = separator < 0 ? link : link.slice(0, separator);
      const fragment = separator < 0 ? '' : link.slice(separator + 1);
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
