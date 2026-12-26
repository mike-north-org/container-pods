/** Install the packed package in an isolated consumer and verify its example. */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { validateExampleOutput } from './example-output.mjs';

const root = resolve(import.meta.dirname, '..');
const example = process.argv.includes('--bare-template')
  ? 'bare-template'
  : process.argv.includes('--bare')
    ? 'bare'
    : 'lxd';
const retained = process.env.EXAMPLE_CONSUMER_DIR;
const temp = retained ? resolve(retained) : mkdtempSync(join(tmpdir(), 'container-pods-example-'));
if (retained) mkdirSync(temp, { recursive: true });
const env = {
  ...process.env,
  NODE_PATH: '',
  NODE_OPTIONS: '',
  npm_config_cache: join(temp, 'cache'),
};
const run = (command, args, cwd = temp) =>
  execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
try {
  const packed = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', temp], root))[0];
  writeFileSync(join(temp, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  run('npm', ['install', '--omit=dev', join(temp, packed.filename)]);
  copyFileSync(join(root, `examples/${example}.ts`), join(temp, `${example}.ts`));
  // Resolve the compiler and Node declarations within the consumer itself.
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  run('npm', [
    'install',
    '--ignore-scripts',
    '--no-save',
    `typescript@${manifest.devDependencies.typescript}`,
    `@types/node@${manifest.devDependencies['@types/node']}`,
  ]);
  run(process.execPath, [
    join(temp, 'node_modules/typescript/bin/tsc'),
    '--noEmit',
    '--strict',
    '--skipLibCheck',
    '--target',
    'ES2023',
    '--module',
    'nodenext',
    '--moduleResolution',
    'nodenext',
    '--types',
    'node',
    `${example}.ts`,
  ]);
  if (!process.argv.includes('--typecheck-only')) {
    const output = run(process.execPath, [`${example}.ts`]);
    process.stdout.write(output);
    validateExampleOutput(
      output,
      example,
      process.platform,
      process.env.LXD_EXAMPLE_EXPECTED_FINGERPRINT,
    );
  }
} finally {
  if (!retained) rmSync(temp, { recursive: true, force: true });
}
