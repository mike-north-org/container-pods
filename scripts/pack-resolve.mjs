/** Check the installed archive's export closure and runtime dependency boundary. */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { auditSpecifiers } from './pack-audit.mjs';
import { validateContents } from './pack-contents.mjs';

const installed = realpathSync(process.argv[2]);
const files = JSON.parse(process.argv[3]);
const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
const shipped = new Set(files);
const visited = new Set();
const queue = [];
/** Accept only files actually supplied by this archive. */
function enqueue(path) {
  const name = relative(installed, path).split('\\').join('/');
  if (name.startsWith('../') || !shipped.has(name))
    throw new Error(`File outside package or not shipped: ${name}`);
  if (!visited.has(name)) queue.push(name);
}
/** All export conditions identify public targets. */
function targets(value) {
  if (typeof value === 'string') enqueue(resolve(installed, value));
  else if (value && typeof value === 'object')
    for (const child of Object.values(value)) targets(child);
}
targets(manifest.exports);
while (queue.length) {
  const file = queue.pop();
  if (visited.has(file)) continue;
  visited.add(file);
  if (!file.endsWith('.js') && !file.endsWith('.d.ts')) continue;
  const path = join(installed, file);
  const source = readFileSync(path, 'utf8');
  const declaration = file.endsWith('.d.ts');
  const commonjs = createRequire(path).resolve;
  const dependencies = { ...manifest.dependencies, ...manifest.peerDependencies };
  auditSpecifiers(source, dependencies, (name, kind) => {
    if (name.startsWith('.')) {
      if (declaration) {
        enqueue(resolve(dirname(path), name.replace(/\.js$/, '.d.ts')));
      } else {
        const url =
          kind === 'require'
            ? pathToFileURL(commonjs(name)).href
            : import.meta.resolve(name, pathToFileURL(path).href);
        const target = fileURLToPath(url);
        enqueue(target);
        if (!statSync(target).isFile()) throw new Error(`Not a file: ${target}`);
      }
    } else if (!declaration) {
      if (kind === 'require') commonjs(name);
      else import.meta.resolve(name, pathToFileURL(path).href);
    }
  });
  if (declaration) {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    for (const ref of tree.referencedFiles) enqueue(resolve(dirname(path), ref.fileName));
  }
}
const extras = files.filter(
  (file) => !visited.has(file) && !['LICENSE', 'README.md', 'package.json'].includes(file),
);
if (extras.length) throw new Error(`Forbidden archive entry: ${extras.join(', ')}`);
validateContents(
  files,
  [...visited].filter((file) => file !== 'package.json'),
);
