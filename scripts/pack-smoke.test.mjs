/** Mutations reproduce consumer failures against a real packed installation. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';

const root = resolve(import.meta.dirname, '..');

test('packed smoke rejects archive and consumer regressions', { timeout: 180000 }, () => {
  const temp = mkdtempSync(join(tmpdir(), 'pack-regression-'));
  try {
    for (const name of ['src', 'dist', 'scripts', 'test/consumer']) {
      cpSync(join(root, name), join(temp, name), { recursive: true });
    }
    for (const name of [
      'package.json',
      'tsconfig.json',
      'tsconfig.build.json',
      'README.md',
      'LICENSE',
    ]) {
      cpSync(join(root, name), join(temp, name));
    }
    symlinkSync(join(root, 'node_modules'), join(temp, 'node_modules'), 'dir');
    const manifestPath = join(temp, 'package.json');
    const original = readFileSync(manifestPath, 'utf8');
    const indexPath = join(temp, 'dist/index.js');
    const index = readFileSync(indexPath, 'utf8');
    const smokeFails = (pattern) =>
      assert.throws(
        () =>
          execFileSync(process.execPath, ['scripts/pack-smoke.mjs'], { cwd: temp, stdio: 'pipe' }),
        (error) => {
          assert.match(String(error.stderr), pattern);
          return true;
        },
      );
    const fixture = join(temp, 'dist/host.fixture.js');
    writeFileSync(fixture, 'export const sample = 1;');
    smokeFails(/Forbidden archive entry: dist\/host\.fixture\.js/);
    rmSync(fixture);
    mkdirSync(join(temp, 'src/__fixtures__'));
    writeFileSync(join(temp, 'src/__fixtures__/host.ts'), 'export const sample = 1;');
    execFileSync(
      process.execPath,
      ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'],
      { cwd: temp },
    );
    smokeFails(/Forbidden archive entry: dist\/__fixtures__\/host/);
    rmSync(join(temp, 'src/__fixtures__'), { recursive: true });
    rmSync(join(temp, 'dist/__fixtures__'), { recursive: true });
    writeFileSync(
      indexPath,
      `${index}\nexport const deferred = () => import('./.pack-resolver.mjs');\n`,
    );
    smokeFails(/ENOENT/);
    writeFileSync(indexPath, `${index}\nexport const deferred = () => import('./readers');\n`);
    smokeFails(/ENOENT/);
    writeFileSync(indexPath, index);
    const manifest = JSON.parse(original);
    manifest.exports['./conformance'].default = './dist/exec.js';
    writeFileSync(manifestPath, JSON.stringify(manifest));
    smokeFails(/does not provide an export named 'podDriverConformance'/);
    manifest.exports['./conformance'].default = './dist/conformance.js';
    // The extra runtime entry works, but its declaration does not define a module.
    writeFileSync(join(temp, 'src/extra.ts'), 'export const extra = 1;');
    writeFileSync(join(temp, 'dist/extra.js'), 'export const extra = 1;');
    writeFileSync(join(temp, 'dist/extra.d.ts'), '');
    manifest.exports['./extra'] = './dist/extra.js';
    writeFileSync(manifestPath, JSON.stringify(manifest));
    smokeFails(/TS2306/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
