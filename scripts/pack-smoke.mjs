/** Exercise the published archive as an isolated ESM and TypeScript consumer. */
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import process from 'node:process';
import { requiredEntries } from './pack-audit.mjs';
import { validateContents } from './pack-contents.mjs';
import { validateExports } from './pack-policy.mjs';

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
  run(process.execPath, [join(root, 'scripts/check-source.mjs')], root);
  const output = join(temp, 'compiler-output');
  const emitted = run(
    process.execPath,
    [
      join(root, 'node_modules/typescript/bin/tsc'),
      '-p',
      join(root, 'tsconfig.build.json'),
      '--outDir',
      output,
      '--listEmittedFiles',
    ],
    root,
  );
  const expected = emitted
    .split('\n')
    .filter((line) => line.startsWith('TSFILE: '))
    .map((line) => `dist/${relative(output, line.slice(8)).split('\\').join('/')}`);
  const packed = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', temp], root))[0];
  const files = packed.files.map((file) => file.path);
  console.log(`Tarball size: ${packed.size} bytes\n${files.join('\n')}`);
  validateContents(files, expected);
  writeFileSync(join(temp, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  run('npm', ['install', '--omit=dev', join(temp, packed.filename)]);
  const installed = join(temp, 'node_modules', manifest.name);
  const published = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
  validateExports(published.exports, files);
  requiredEntries(published.exports);
  run(process.execPath, [
    '--experimental-import-meta-resolve',
    join(root, 'scripts/pack-resolve.mjs'),
    installed,
    JSON.stringify(files),
  ]);
  const entries = Object.keys(published.exports).filter((entry) => entry !== './package.json');
  const imports = entries.map((entry) =>
    entry === '.' ? manifest.name : `${manifest.name}/${entry.slice(2)}`,
  );
  const source = imports
    .map((entry, index) => `import * as entry${index} from '${entry}';`)
    .join('\n');
  const named =
    "import { createDockerDriver, inspectDockerNode, createLocalExec, LxdWrongInstanceTypeError } from 'container-pods';\nimport { podDriverConformance } from 'container-pods/conformance';\nimport { parseProcStat, parseMacosCpuTicks, readMacosNode } from 'container-pods/readers';\nimport { launchSystemdProcess } from 'container-pods/process';\n";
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
  // Plan from the installed example without granting node access.
  copyFileSync(
    join(installed, 'examples/docker/devcontainer.json'),
    join(temp, 'devcontainer.json'),
  );
  run(process.execPath, [join(installed, 'examples/docker.mjs'), '--plan']);
  // Preserve exactly the archive that passed all consumer checks when requested by a release.
  if (process.argv[2]) copyFileSync(join(temp, packed.filename), resolve(process.argv[2]));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
