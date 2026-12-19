/** Exercise the published archive as an isolated ESM and TypeScript consumer. */
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { validateContents } from './pack-contents.mjs';
import { auditSpecifiers, requiredEntries } from './pack-audit.mjs';

const root = resolve(import.meta.dirname, '..');
const temp = mkdtempSync(join(tmpdir(), 'container-pods-pack-'));
const env = {
  ...process.env,
  NODE_PATH: '',
  NODE_OPTIONS: '',
  npm_config_cache: join(temp, 'cache'),
};
const run = (command, args, cwd = temp) =>
  execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

try {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const packed = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', temp], root))[0];
  const files = packed.files.map((file) => file.path);
  console.log(`Tarball size: ${packed.size} bytes\n${files.join('\n')}`);
  const config = ts.readConfigFile(join(root, 'tsconfig.build.json'), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  if (config.error || parsed.errors.length) throw new Error('Invalid build configuration');
  const expected = parsed.fileNames.flatMap((file) => {
    const base = relative(join(root, 'src'), file).replace(/\.ts$/, '');
    return [`dist/${base}.js`, `dist/${base}.d.ts`];
  });
  validateContents(files, expected);

  writeFileSync(join(temp, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  run('npm', ['install', '--omit=dev', join(temp, packed.filename)]);
  const installed = join(temp, 'node_modules', manifest.name);
  const published = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
  requiredEntries(published.exports);
  for (const file of files.filter((name) => name.endsWith('.js'))) {
    const path = join(installed, file);
    const helper = join(dirname(path), '.pack-resolver.mjs');
    writeFileSync(helper, 'export const resolve = (name) => import.meta.resolve(name);\n');
    try {
      const esm = await import(pathToFileURL(helper).href);
      const commonjs = createRequire(path).resolve;
      auditSpecifiers(readFileSync(path, 'utf8'), published.dependencies ?? {}, (name, kind) => {
        if (kind === 'require') return commonjs(name);
        const url = esm.resolve(name);
        if (url.startsWith('file:') && !statSync(fileURLToPath(url)).isFile()) {
          throw new Error(`Not a file: ${url}`);
        }
      });
    } finally {
      rmSync(helper);
    }
  }
  const entries = Object.keys(published.exports).filter((entry) => entry !== './package.json');
  const imports = entries.map((entry) =>
    entry === '.' ? manifest.name : `${manifest.name}/${entry.slice(2)}`,
  );
  const source = imports
    .map((entry, index) => `import * as entry${index} from '${entry}';`)
    .join('\n');
  const named =
    "import { createLocalExec } from 'container-pods';\nimport { podDriverConformance } from 'container-pods/conformance';\nimport { parseProcStat } from 'container-pods/readers';\nimport { launchSystemdProcess } from 'container-pods/process';\n";
  writeFileSync(join(temp, 'consumer.mjs'), `${named}\n${source}`);
  run(process.execPath, ['consumer.mjs']);

  // Install compiler and Node declarations only after runtime resolution has succeeded.
  run('npm', [
    'install',
    '--ignore-scripts',
    '--no-save',
    `typescript@${manifest.devDependencies.typescript}`,
    `@types/node@${manifest.devDependencies['@types/node']}`,
  ]);
  writeFileSync(
    join(temp, 'consumer.ts'),
    `${readFileSync(join(root, 'test/consumer/pack-consumer.ts'), 'utf8')}\n${source}`,
  );
  for (const resolution of ['nodenext', 'bundler']) {
    run(process.execPath, [
      join(temp, 'node_modules/typescript/bin/tsc'),
      '--noEmit',
      '--strict',
      '--types',
      'node',
      '--target',
      'ES2023',
      '--module',
      resolution === 'nodenext' ? 'nodenext' : 'esnext',
      '--moduleResolution',
      resolution,
      'consumer.ts',
    ]);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
