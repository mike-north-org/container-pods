/** Audit runtime imports from every shipped JavaScript module. */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { dirname, join, relative } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { auditSpecifiers } from './pack-audit.mjs';
import { validateModules } from './pack-policy.mjs';

const installed = realpathSync(process.argv[2]);
const files = JSON.parse(process.argv[3]);
const shipped = new Set(files);
const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
const dependencies = { ...manifest.dependencies, ...manifest.peerDependencies };
validateModules(files, (file) => {
  let dir = dirname(join(installed, file));
  while (dir !== installed) {
    const path = join(dir, 'package.json');
    if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')).type;
    dir = dirname(dir);
  }
  return manifest.type;
});
for (const file of files.filter((name) => /\.(?:js|mjs|cjs)$/.test(name))) {
  const path = join(installed, file);
  const commonjs = createRequire(path).resolve;
  // The installed tutorial imports the package itself through its exports map.
  const imports =
    file === 'examples/docker.mjs'
      ? { ...dependencies, [manifest.name]: manifest.version }
      : dependencies;
  auditSpecifiers(readFileSync(path, 'utf8'), imports, (name, kind) => {
    if (isBuiltin(name)) return;
    const url =
      kind === 'require' ? commonjs(name) : import.meta.resolve(name, pathToFileURL(path).href);
    const target =
      kind === 'require' ? url : url.startsWith('file:') ? fileURLToPath(url) : undefined;
    if (target && (name.startsWith('.') || name === manifest.name)) {
      const entry = relative(installed, target).split('\\').join('/');
      if (entry.startsWith('../') || !shipped.has(entry))
        throw new Error(`File outside package or not shipped: ${entry}`);
    }
    if (target && !statSync(target).isFile()) throw new Error(`Not a file: ${target}`);
  });
}
