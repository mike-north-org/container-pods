/** Install the packed package in an isolated consumer and verify its example. */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { validateExampleOutput } from './example-output.mjs';

const root = resolve(import.meta.dirname, '..');
const temp = mkdtempSync(join(tmpdir(), 'container-pods-example-'));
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
  copyFileSync(join(root, 'examples/lxd.ts'), join(temp, 'lxd.ts'));
  // The installed archive supplies types, while the repository supplies the compiler.
  run(process.execPath, [
    join(root, 'node_modules/typescript/bin/tsc'),
    '--noEmit',
    '--strict',
    '--skipLibCheck',
    '--target',
    'ES2023',
    '--module',
    'nodenext',
    '--moduleResolution',
    'nodenext',
    '--typeRoots',
    join(root, 'node_modules/@types'),
    'lxd.ts',
  ]);
  const output = run(process.execPath, ['lxd.ts']);
  process.stdout.write(output);
  validateExampleOutput(output);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
