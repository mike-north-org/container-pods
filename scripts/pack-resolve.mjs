/** Audit installed imports using Node's ESM resolver from each actual importer. */
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { auditSpecifiers } from './pack-audit.mjs';

const installed = process.argv[2];
const files = JSON.parse(process.argv[3]);
const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
for (const file of files) {
  const path = join(installed, file);
  const commonjs = createRequire(path).resolve;
  auditSpecifiers(readFileSync(path, 'utf8'), manifest.dependencies ?? {}, (name, kind) => {
    if (kind === 'require') return commonjs(name);
    const url = import.meta.resolve(name, pathToFileURL(path).href);
    if (url.startsWith('file:') && !statSync(fileURLToPath(url)).isFile()) {
      throw new Error(`Not a file: ${url}`);
    }
  });
}
