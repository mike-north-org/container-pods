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
    writeFileSync(join(temp, 'adapter.cjs'), "require('consumer-only/missing.js');");
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            '--experimental-import-meta-resolve',
            join(root, 'scripts/pack-resolve.mjs'),
            temp,
            JSON.stringify(['adapter.cjs']),
          ],
          { stdio: 'pipe' },
        ),
      (error) => {
        assert.match(String(error.stderr), /CommonJS/);
        return true;
      },
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('audits every shipped module and rejects a missing declared subpath', () => {
  const temp = mkdtempSync(join(tmpdir(), 'pack-audit-'));
  try {
    mkdirSync(join(temp, 'node_modules/declared'), { recursive: true });
    writeFileSync(
      join(temp, 'package.json'),
      JSON.stringify({ type: 'module', dependencies: { declared: '1.0.0' } }),
    );
    writeFileSync(
      join(temp, 'node_modules/declared/package.json'),
      JSON.stringify({ name: 'declared', version: '1.0.0', type: 'module' }),
    );
    writeFileSync(
      join(temp, 'adapter.mjs'),
      "export const deferred = () => import('declared/missing.js');",
    );
    mkdirSync(join(temp, 'nested'));
    writeFileSync(join(temp, 'nested/package.json'), JSON.stringify({ type: 'commonjs' }));
    writeFileSync(join(temp, 'nested/adapter.js'), "module.require('missing-review-dependency');");
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            '--experimental-import-meta-resolve',
            join(root, 'scripts/pack-resolve.mjs'),
            temp,
            JSON.stringify(['nested/package.json', 'nested/adapter.js']),
          ],
          { stdio: 'pipe' },
        ),
      (error) => {
        assert.match(String(error.stderr), /CommonJS archive module/);
        return true;
      },
    );
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            '--experimental-import-meta-resolve',
            join(root, 'scripts/pack-resolve.mjs'),
            temp,
            JSON.stringify(['adapter.mjs']),
          ],
          { stdio: 'pipe' },
        ),
      (error) => {
        assert.match(String(error.stderr), /ENOENT/);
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
    for (const name of [
      'src',
      'dist',
      'scripts',
      'test/consumer',
      'examples/docker.mjs',
      'examples/docker/devcontainer.json',
    ]) {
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
    const sourceTest = join(temp, 'src/review-layout.test.ts');
    writeFileSync(sourceTest, 'export const sample = 1;');
    smokeFails(/Forbidden source path/);
    rmSync(sourceTest);
    const samples = join(temp, 'test/review-samples');
    mkdirSync(samples);
    writeFileSync(join(samples, 'source-layout.test.ts'), 'export const sample = 1;');
    const link = join(temp, 'src/review-linked');
    symlinkSync('../test/review-samples', link, 'dir');
    assert.throws(
      () =>
        execFileSync(process.execPath, ['scripts/check-source.mjs'], { cwd: temp, stdio: 'pipe' }),
      (error) => {
        assert.match(String(error.stderr), /Symlink in source/);
        return true;
      },
    );
    rmSync(link);
    rmSync(samples, { recursive: true });
    writeFileSync(
      join(temp, 'src/adapter.cts'),
      "module.exports = () => module.require('missing-review-dependency');",
    );
    execFileSync(
      process.execPath,
      ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'],
      { cwd: temp },
    );
    smokeFails(/CommonJS/);
    rmSync(join(temp, 'src/adapter.cts'));
    rmSync(join(temp, 'dist/adapter.cjs'));
    rmSync(join(temp, 'dist/adapter.d.cts'));
    const jsonManifest = JSON.parse(original);
    jsonManifest.exports['./package.json'] = './dist/missing-review.json';
    writeFileSync(manifestPath, JSON.stringify(jsonManifest));
    smokeFails(/Missing export target/);
    writeFileSync(manifestPath, original);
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
    writeFileSync(
      indexPath,
      `${index}\nexport const deferred = () => import('jsonc-parser/lib/umd/no-such-file.js');\n`,
    );
    smokeFails(/ENOENT/);
    writeFileSync(join(temp, 'src/adapter.mts'), 'export const value = 1;');
    execFileSync(
      process.execPath,
      ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'],
      { cwd: temp },
    );
    writeFileSync(join(temp, 'dist/adapter.mjs'), "export { value } from './missing.js';");
    writeFileSync(indexPath, `${index}\nexport const deferred = () => import('./adapter.mjs');\n`);
    smokeFails(/not shipped/);
    rmSync(join(temp, 'src/adapter.mts'));
    rmSync(join(temp, 'dist/adapter.mjs'));
    rmSync(join(temp, 'dist/adapter.d.mts'));
    writeFileSync(indexPath, index);
    writeFileSync(join(temp, 'src/shape.ts'), 'export interface Shape { readonly value: string }');
    execFileSync(
      process.execPath,
      ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'],
      { cwd: temp },
    );
    const declarations = join(temp, 'dist/index.d.ts');
    writeFileSync(
      declarations,
      `${readFileSync(declarations, 'utf8')}\nimport Shape = require('./shape.js');\nexport type PublicShape = Shape.Shape;\n`,
    );
    const consumer = join(temp, 'test/consumer/pack-consumer.ts');
    const fixtureSource = readFileSync(consumer, 'utf8');
    writeFileSync(
      consumer,
      `${fixtureSource}\nimport type { PublicShape } from 'container-pods';\nexport const shape: PublicShape = { value: 'ok' };\n`,
    );
    execFileSync(process.execPath, ['scripts/pack-smoke.mjs'], { cwd: temp, stdio: 'pipe' });
    writeFileSync(consumer, fixtureSource);
    rmSync(join(temp, 'src/shape.ts'));
    rmSync(join(temp, 'dist/shape.js'));
    rmSync(join(temp, 'dist/shape.d.ts'));
    execFileSync(
      process.execPath,
      ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'],
      { cwd: temp },
    );
    const readersPath = join(temp, 'dist/readers.js');
    const readers = readFileSync(readersPath, 'utf8');
    assert.match(readers, /export async function readMacosNode/);
    writeFileSync(
      readersPath,
      readers.replace('export async function readMacosNode', 'async function readMacosNode'),
    );
    smokeFails(/does not provide an export named 'readMacosNode'/);
    writeFileSync(readersPath, readers);
    const manifest = JSON.parse(original);
    manifest.files.push('!dist/lxd/inventory.d.ts');
    writeFileSync(manifestPath, JSON.stringify(manifest));
    smokeFails(/Missing dist\/lxd\/inventory\.d\.ts/);
    manifest.files.pop();
    manifest.exports['./conformance'].default = './dist/exec.js';
    manifest.exports['./retain'] = './dist/conformance.js';
    writeFileSync(manifestPath, JSON.stringify(manifest));
    smokeFails(/does not provide an export named 'podDriverConformance'/);
    manifest.exports['./conformance'].default = './dist/conformance.js';
    delete manifest.exports['./retain'];
    // The extra runtime entry works, but has no declaration.
    manifest.exports['./extra'] = './dist/readers.js?missing';
    writeFileSync(manifestPath, JSON.stringify(manifest));
    smokeFails(/Missing export target/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
