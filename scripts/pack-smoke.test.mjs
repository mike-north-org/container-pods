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

test('consumer-only dependency does not authorize a package import', () => {
  const temp = mkdtempSync(join(tmpdir(), 'pack-consumer-dep-'));
  try {
    const installed = join(temp, 'node_modules/container-pods');
    const dependency = join(temp, 'node_modules/consumer-only');
    mkdirSync(installed, { recursive: true });
    mkdirSync(dependency, { recursive: true });
    writeFileSync(
      join(temp, 'package.json'),
      JSON.stringify({ dependencies: { 'consumer-only': '1.0.0' } }),
    );
    writeFileSync(
      join(dependency, 'package.json'),
      JSON.stringify({ name: 'consumer-only', version: '1.0.0', main: 'index.js' }),
    );
    writeFileSync(join(dependency, 'index.js'), 'module.exports = 1;');
    writeFileSync(
      join(installed, 'package.json'),
      JSON.stringify({ type: 'module', exports: { '.': './index.js' } }),
    );
    writeFileSync(
      join(installed, 'index.js'),
      "export const deferred = () => import('consumer-only');",
    );
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            '--experimental-import-meta-resolve',
            join(root, 'scripts/pack-resolve.mjs'),
            installed,
            JSON.stringify(['package.json', 'index.js']),
          ],
          { stdio: 'pipe' },
        ),
      (error) => {
        assert.match(String(error.stderr), /Undeclared runtime dependency: consumer-only/);
        return true;
      },
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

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
    mkdirSync(join(temp, 'src/pod-fixtures'));
    writeFileSync(join(temp, 'src/pod-fixtures/host.ts'), 'export const sample = 1;');
    execFileSync(
      process.execPath,
      ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'],
      { cwd: temp },
    );
    smokeFails(/Forbidden archive entry: dist\/pod-fixtures\/host/);
    rmSync(join(temp, 'src/pod-fixtures'), { recursive: true });
    rmSync(join(temp, 'dist/pod-fixtures'), { recursive: true });
    writeFileSync(
      indexPath,
      `${index}\nexport const deferred = () => import('../../../package.json', { with: { type: 'json' } });\n`,
    );
    smokeFails(/outside|not shipped/i);
    writeFileSync(
      indexPath,
      `${index}\nexport const deferred = () => import('./.pack-resolver.mjs');\n`,
    );
    smokeFails(/not shipped/);
    writeFileSync(indexPath, `${index}\nexport const deferred = () => import('./readers');\n`);
    smokeFails(/not shipped/);
    writeFileSync(indexPath, index);
    const manifest = JSON.parse(original);
    manifest.exports['./conformance'].default = './dist/exec.js';
    manifest.exports['./retain'] = './dist/conformance.js';
    writeFileSync(manifestPath, JSON.stringify(manifest));
    smokeFails(/does not provide an export named 'podDriverConformance'/);
    manifest.exports['./conformance'].default = './dist/conformance.js';
    delete manifest.exports['./retain'];
    // The extra runtime entry works, but has no declaration.
    writeFileSync(join(temp, 'src/extra.ts'), 'export const extra = 1;');
    writeFileSync(join(temp, 'dist/extra.js'), 'export const extra = 1;');
    manifest.exports['./extra'] = './dist/extra.js';
    writeFileSync(manifestPath, JSON.stringify(manifest));
    smokeFails(/TS7016/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
