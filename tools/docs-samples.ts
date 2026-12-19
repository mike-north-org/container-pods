/** Check documentation fences and links against the published API and repository tree. */
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import MarkdownIt from 'markdown-it';
import ts from 'typescript';

/** A standalone example and the location of its opening fence. */
export interface Sample {
  source: string;
  file: string;
  line: number;
}
const markdown = new MarkdownIt();

/** Extract explicitly classified fences; unsupported languages cannot evade checking. */
export function extractTypeScript(text: string, file: string): Sample[] {
  return markdown.parse(text, {}).flatMap((token) => {
    if (token.type !== 'fence') return [];
    const language = token.info.trim().split(/\s+/)[0];
    const line = (token.map?.[0] ?? 0) + 1;
    if (language === 'ts' || language === 'typescript')
      return [{ source: token.content, file, line }];
    if (language === 'sh' || language === 'text') return [];
    throw new Error(`${file}:${String(line)}: unsupported or missing fence language`);
  });
}

/** Find relative Markdown link destinations, including reference-style links. */
export function relativeLinks(text: string): string[] {
  return markdown.parse(text, {}).flatMap((token) =>
    (token.children ?? []).flatMap((child) => {
      if (child.type !== 'link_open' && child.type !== 'image') return [];
      const href = child.attrGet(child.type === 'image' ? 'src' : 'href');
      return typeof href === 'string' && !/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(href) ? [href] : [];
    }),
  );
}

/** Compile in a temporary consumer with only the package exposed through its export map. */
export function checkSamples(samples: Sample[]): readonly ts.Diagnostic[] {
  const directory = mkdtempSync(resolve(tmpdir(), 'container-pods-docs-'));
  try {
    const modules = resolve(directory, 'node_modules');
    mkdirSync(modules);
    symlinkSync(process.cwd(), resolve(modules, 'container-pods'), 'dir');
    symlinkSync(resolve('node_modules/@types'), resolve(modules, '@types'), 'dir');
    writeFileSync(resolve(directory, 'package.json'), '{"type":"module"}');
    const files = samples.map((sample, index) => {
      const file = resolve(directory, `sample-${String(index)}.ts`);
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
    const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram(files, options, host));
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

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(process.argv[2] ?? '.');
  const files = [resolve(root, 'README.md'), ...pages(resolve(root, 'docs'))];
  const samples: Sample[] = [];
  let failed = false;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    samples.push(...extractTypeScript(text, file));
    for (const link of relativeLinks(text)) {
      const target = decodeURIComponent(link.split(/[?#]/)[0] ?? '');
      if (target && !existsSync(resolve(dirname(file), target))) {
        console.error(`${file}: missing link ${link}`);
        failed = true;
      }
    }
  }
  if (!samples.length) throw new Error('No TypeScript documentation samples found');
  const diagnostics = checkSamples(samples);
  for (const diagnostic of diagnostics)
    console.error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  if (failed || diagnostics.length) process.exitCode = 1;
  else console.log(`Typechecked ${String(samples.length)} documentation samples and checked links`);
}
