/** Extract and typecheck standalone TypeScript examples against the public package. */
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

/** Return complete TypeScript fences; an unfinished fence is an error. */
export function extractTypeScript(markdown: string): string[] {
  const samples: string[] = [];
  let current: string[] | undefined;
  for (const line of markdown.split('\n')) {
    if (current) {
      if (/^```\s*$/.test(line)) {
        samples.push(current.join('\n') + '\n');
        current = undefined;
      } else current.push(line);
    } else if (/^```(?:ts|typescript)\s*$/.test(line)) current = [];
  }
  if (current) throw new Error('Unclosed TypeScript fence');
  return samples;
}

/** Typecheck each sample in its own module, using the package's built declarations. */
export function checkSamples(samples: string[]): readonly ts.Diagnostic[] {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: ['node'],
  };
  const files = new Map(
    samples.map((sample, index) => [resolve(`.docs-sample-${String(index)}.ts`), sample]),
  );
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.readFile = (file) => files.get(file) ?? readFile(file);
  host.fileExists = (file) => files.has(file) || fileExists(file);
  const program = ts.createProgram([...files.keys()], options, host);
  return ts.getPreEmitDiagnostics(program);
}

/** Read all Markdown pages beneath the reference directory. */
function pages(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    return entry.isDirectory() ? pages(path) : entry.name.endsWith('.md') ? [path] : [];
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const files = [resolve('README.md'), ...pages('docs')];
  const samples = files.flatMap((file) => extractTypeScript(readFileSync(file, 'utf8')));
  const diagnostics = checkSamples(samples);
  if (diagnostics.length) {
    console.error(
      ts.formatDiagnosticsWithColorAndContext(diagnostics, {
        getCurrentDirectory: () => process.cwd(),
        getCanonicalFileName: (file) => file,
        getNewLine: () => '\n',
      }),
    );
    process.exitCode = 1;
  } else console.log(`Typechecked ${String(samples.length)} documentation samples`);
}
