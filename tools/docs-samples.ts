/** Check documentation fences and links against the published API and repository tree. */
import {
  cpSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import MarkdownIt from 'markdown-it';
import ts from 'typescript';
import { markdownFiles } from '../scripts/markdown-list.mjs';
import { releaseSections } from '../scripts/check-changelog.mjs';

/** A standalone example and the location of its opening fence. */
export interface Sample {
  source: string;
  file: string;
  line: number;
  tsx?: boolean;
}
const markdown = new MarkdownIt({ html: true, linkify: false });

/** Reject raw HTML wherever it appears in a Markdown token tree. */
function containsHtml(token: { type: string; children?: readonly HtmlToken[] | null }): boolean {
  if (token.type === 'html_block' || token.type === 'html_inline') return true;
  return (token.children ?? []).some(containsHtml);
}

/** The recursive portion of a Markdown token needed for HTML classification. */
type HtmlToken = { type: string; children?: readonly HtmlToken[] | null };

/** Require one verified recipe for each supported quickstart. */
export function checkReadmeRecipes(text: string): void {
  const fences = markdown.parse(text, {}).filter((token) => token.type === 'fence');
  for (const kind of ['bare', 'lxd']) {
    const label = `sh examples/${kind}/quickstart.sh`;
    const matches = fences.filter((token) => token.info.trim() === label);
    if (
      matches.length !== 1 ||
      matches[0]?.content !== readFileSync(resolve(`examples/${kind}/quickstart.sh`), 'utf8')
    )
      throw new Error(`README.md: expected exactly one matching ${kind} quickstart`);
  }
}

/** Select the newest stable release announced by the changelog. */
export function stableRelease(changelog: string): string | undefined {
  return releaseSections(changelog).find((version) => /^\d+\.\d+\.\d+$/.test(version));
}

/** Keep release install and checkout pins aligned with the stable release. */
export function checkQuickstart(script: string, kind: 'bare' | 'lxd', version: string): void {
  const tail =
    kind === 'bare'
      ? 'node --experimental-strip-types examples/bare.ts'
      : 'LXD_SOCKET="$LXD_EXAMPLE_SOCKET" lxc --force-local --project default image copy ubuntu-minimal:24.04 local: --alias "$LXD_EXAMPLE_IMAGE"\nnode --experimental-strip-types examples/lxd.ts';
  const expected = `#!/usr/bin/env bash\nset -euo pipefail\ngit clone --branch v${version} https://github.com/mike-north-org/container-pods.git container-pods\ncd container-pods\nnpm ci\nnpm run build\n${tail}\n`;
  if (script !== expected) throw new Error(`Quickstart ${kind} checkout does not match release`);
}

/** Keep release install and checkout pins aligned with the stable release. */
export function checkReleasePins(text: string, version: string | undefined): void {
  const parts = markdown
    .parse(text, {})
    .flatMap((token) =>
      (token.children ?? [])
        .filter((child) => child.type === 'text' || child.type === 'code_inline')
        .map((child) => ({ text: child.content, code: child.type === 'code_inline' })),
    );
  const content = parts.map((part) => part.text).join('\n');
  const installs = [...content.matchAll(/container-pods@([\w.+-]+)/g)].map((match) => match[1]);
  version ??= installs[0];
  if (!version || !/^\d+\.\d+\.\d+$/.test(version))
    throw new Error('README requires a stable release pin');
  if (!installs.length || installs.some((pin) => pin !== version))
    throw new Error('README release pins do not match package version');
  for (const kind of ['bare', 'lxd'] as const) {
    const script = readFileSync(resolve(`examples/${kind}/quickstart.sh`), 'utf8');
    checkQuickstart(script, kind, version);
  }
}

/** Keep repository metadata and raw HTML links out of the documentation. */
export function rejectUnsafeDocLinks(text: string, file: string): void {
  for (const token of markdown.parse(text, {})) {
    for (const child of [token, ...(token.children ?? [])]) {
      if (
        (child.type === 'html_inline' || child.type === 'html_block') &&
        /<(?:a|img)(?=[\s/>])/i.test(child.content)
      )
        throw new Error(`${file}: use Markdown links and images instead of raw HTML`);
      if (child.type !== 'link_open' && child.type !== 'image') continue;
      const href = child.attrGet(child.type === 'image' ? 'src' : 'href');
      if (typeof href !== 'string' || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) continue;
      const path = decodeURIComponent(href.split(/[?#]/)[0] ?? '');
      const target = posix.resolve('/', posix.dirname(file), path);
      if (target.split('/').includes('.git'))
        throw new Error(`${file}: links into .git are not supported`);
    }
  }
}

/** Refuse unstable local source-line links while leaving ordinary fragments to lychee. */
export function rejectLineAnchors(text: string, file: string): void {
  const check = (href: string): void => {
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) return;
    const fragment = href.includes('#') ? href.slice(href.indexOf('#') + 1) : '';
    if (/^L\d+(?:-L\d+)?$/.test(decodeURIComponent(fragment)))
      throw new Error(`${file}: local line anchor ${href}; link the file or a heading instead`);
  };
  for (const token of markdown.parse(text, {})) {
    for (const child of [token, ...(token.children ?? [])]) {
      if (child.type === 'link_open' || child.type === 'image') {
        const href = child.attrGet(child.type === 'image' ? 'src' : 'href');
        if (typeof href === 'string') check(href);
      }
      if (child.type === 'html_block' || child.type === 'html_inline') {
        for (const match of child.content.matchAll(/\b(?:href|src)\s*=\s*["']([^"']*)["']/gi))
          if (match[1]) check(match[1]);
      }
    }
  }
}

/** Extract explicitly classified fences; unsupported languages cannot evade checking. */
export function extractTypeScript(text: string, file: string): Sample[] {
  file = file.replace(/^\.\//, '');
  // API reports contain declaration excerpts, not standalone consumer examples.
  if (/^(?:\.\/)?etc\/[^/]+\.api\.md$/.test(file)) return [];
  let references = 0;
  return markdown.parse(text, {}).flatMap((token) => {
    if (containsHtml(token)) throw new Error(`${file}: raw HTML is not supported`);
    if (token.type === 'code_block')
      throw new Error(`${file}:${String((token.map?.[0] ?? 0) + 1)}: unclassified indented code`);
    if (token.type !== 'fence') return [];
    const language = token.info.trim().split(/\s+/)[0];
    const label = token.info.trim().split(/\s+/)[1];
    const line = (token.map?.[0] ?? 0) + 1;
    const preceding = text
      .split('\n')
      .slice(0, token.map?.[0] ?? 0)
      .join('\n')
      .trimEnd();
    const last = text.split('\n')[(token.map?.[1] ?? 0) - 1] ?? '';
    const closing = last.replace(/^(?: {0,3}>[ \t]?)+/, '').trim();
    if (!new RegExp(`^${token.markup.charAt(0)}{${String(token.markup.length)},}$`).test(closing))
      throw new Error(`${file}:${String(line)}: unclosed fence`);
    if (!language) throw new Error(`${file}:${String(line)}: missing fence language`);
    if (language === 'ts' || language === 'typescript' || language === 'tsx')
      return [{ source: token.content, file, line, ...(language === 'tsx' ? { tsx: true } : {}) }];
    // The installed tutorial and its executable fixture must stay identical.
    if (
      file === 'docs/docker-driver.md' &&
      token.info.trim() === 'json examples/docker/devcontainer.json'
    ) {
      if (token.content !== readFileSync(resolve('examples/docker/devcontainer.json'), 'utf8'))
        throw Error('Docker sample differs from installed configuration');
      return [];
    }
    if (language === 'sh' || language === 'bash') {
      if (
        file === 'README.md' &&
        token.info.trim() === `sh ${label ?? ''}` &&
        label &&
        /^examples\/(?:bare|lxd)\/quickstart\.sh$/.test(label)
      ) {
        if (token.content !== readFileSync(resolve(label), 'utf8'))
          throw new Error(`${file}:${String(line)}: quickstart differs from ${label}`);
        return [];
      }
      throw new Error(`${file}:${String(line)}: unverified shell sample`);
    }
    if (
      token.info.trim() === 'text reference' &&
      file === 'docs/lxd-driver.md' &&
      ++references === 1 &&
      preceding.endsWith(
        'These calls use `example` as the instance name and show a 12-second timeout:',
      )
    )
      return [];
    throw new Error(`${file}:${String(line)}: unclassified fence ${language}`);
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

/** Interpret optional local link checker results without hiding execution errors. */
export function lycheeResult(result: {
  status: number | null;
  error?: NodeJS.ErrnoException;
}): 'unavailable' | 'failed' | 'passed' {
  if (result.error?.code === 'ENOENT') return 'unavailable';
  return !result.error && result.status === 0 ? 'passed' : 'failed';
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = process.cwd();
  const files = markdownFiles(root);
  if (process.argv[2] === '--write-list') {
    const output = process.argv[3];
    if (!output) throw new Error('Missing list path');
    writeFileSync(output, files.join('\n') + '\n');
  } else {
    const samples = files.flatMap((file) => {
      const text = readFileSync(resolve(root, file), 'utf8');
      rejectUnsafeDocLinks(text, file);
      rejectLineAnchors(text, file);
      if (
        file.replace(/^\.\//, '') === 'docs/releasing.md' &&
        !text.includes('bash scripts/verify-release.sh <version>')
      )
        throw new Error('Release guide must reference the verification script');
      if (file.replace(/^\.\//, '') === 'README.md') {
        checkReadmeRecipes(text);
        checkReleasePins(text, stableRelease(readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8')));
      }
      return extractTypeScript(text, file);
    });
    if (!samples.length) throw new Error('No TypeScript documentation samples found');
    const diagnostics = checkSamples(samples);
    for (const diagnostic of diagnostics)
      console.error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    if (diagnostics.length) process.exitCode = 1;
    else console.log(`Typechecked ${String(samples.length)} documentation samples`);
    const result = spawnSync(
      'lychee',
      ['--offline', '--include-fragments', '--root-dir', root, '--', ...files],
      { stdio: 'inherit' },
    );
    const outcome = lycheeResult(result);
    if (outcome === 'unavailable')
      console.log('Lychee not installed; local link checking runs in CI.');
    if (outcome === 'failed') {
      console.error('Lychee local link check failed', result.error ?? '');
      process.exitCode = 1;
    }
  }
}
