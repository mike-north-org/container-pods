/** The API gate covers every published TypeScript entry point. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import ts from 'typescript';
import { undocumentedMembers } from './public-docs.mjs';

test('the LXD API report states the metadata key contract', () => {
  const report = readFileSync('etc/index.api.md', 'utf8');
  assert.match(report, /user\.\s+followed by at least one character/);
  assert.match(report, /no equals sign, NUL or unpaired surrogates/);
  assert.match(report, /apply.*setEnvironment/);
});

test('public nested members and constructors require summaries', () => {
  const fixture = ts.createSourceFile(
    'fixture.d.ts',
    `
    export type Result = { /** accepted */ ok: true; value: string } | { ok: false };
    export class Failure { constructor(); }
  `,
    ts.ScriptTarget.Latest,
    true,
  );
  assert.deepEqual(
    undocumentedMembers(fixture).map((item) => item.name),
    ['ok', 'value', 'ok', 'constructor'],
  );
});

test('published declarations document their nested members', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const entries = Object.values(pkg.exports).filter((entry) => typeof entry === 'object');
  const program = ts.createProgram(
    entries.map((entry) => entry.types),
    {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      skipLibCheck: true,
    },
  );
  const checker = program.getTypeChecker();
  const missing = [];
  for (const entry of entries) {
    const source = program.getSourceFile(entry.types);
    for (const exported of checker.getExportsOfModule(checker.getSymbolAtLocation(source))) {
      const symbol =
        exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      for (const declaration of symbol.declarations ?? [])
        missing.push(...undocumentedMembers(declaration));
    }
  }
  assert.deepEqual(missing, []);
});

test('the committed export map detects changed runtime mappings and aliases', async () => {
  const { checkExportMap } = await import('./check-export-map.mjs');
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const contract = JSON.parse(readFileSync('etc/exports.api.json', 'utf8'));
  assert.doesNotThrow(() => checkExportMap(pkg.exports, contract));
  const changed = JSON.parse(JSON.stringify(pkg.exports));
  changed['./conformance'].default = './dist/process.js';
  assert.throws(() => checkExportMap(changed, contract));
  const alias = JSON.parse(JSON.stringify(pkg.exports));
  alias['./alias'] = alias['./conformance'];
  assert.throws(() => checkExportMap(alias, contract));
  const reordered = JSON.parse(JSON.stringify(pkg.exports));
  reordered['./conformance'] = {
    default: reordered['./conformance'].default,
    types: reordered['./conformance'].types,
  };
  assert.throws(() => checkExportMap(reordered, contract));
});

test('runtime entry points provide every declared value export', async () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const entries = Object.entries(pkg.exports).filter(([, entry]) => typeof entry === 'object');
  const program = ts.createProgram(
    entries.map(([, entry]) => entry.types),
    {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      skipLibCheck: true,
    },
  );
  const checker = program.getTypeChecker();
  for (const [key, entry] of entries) {
    const source = program.getSourceFile(entry.types);
    const runtime = await import(key === '.' ? pkg.name : pkg.name + key.slice(1));
    for (const exported of checker.getExportsOfModule(checker.getSymbolAtLocation(source))) {
      const symbol =
        exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      if (symbol.flags & ts.SymbolFlags.Value)
        assert.ok(exported.name in runtime, `${entry.default} lacks ${exported.name}`);
    }
  }
});

test('each published declaration entry has an API Extractor report configuration', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  for (const target of Object.values(pkg.exports)) {
    if (typeof target !== 'object' || !target.types) continue;
    const name = target.types
      .split('/')
      .at(-1)
      .replace(/\.d\.ts$/, '');
    const config = JSON.parse(readFileSync(`api-extractor.${name}.json`, 'utf8'));
    assert.equal(config.mainEntryPointFilePath, `<projectFolder>/${target.types.slice(2)}`);
    assert.equal(config.apiReport.enabled, true);
    assert.equal(config.apiReport.reportFileName, `${name}.api.md`);
    assert.ok(
      pkg.scripts['check:api'].includes(
        name === 'index'
          ? 'node scripts/lxd-api-report.mjs'
          : `--config api-extractor.${name}.json`,
      ),
      `check:api must invoke the ${name} report`,
    );
  }
});

test('root report records concrete LXD driver methods', () => {
  const report = readFileSync('etc/index.api.md', 'utf8');
  const driver = report.match(
    /export (?:interface|type) LxdDriver\b[^]*?(?=\r?\n\/\/ @|\r?\nexport |\r?\n```)/,
  )?.[0];
  assert.ok(driver, 'LxdDriver declaration must be present');
  assert.match(driver, /requireInstance\(name: string\)/);
  assert.match(driver, /pinIPv4\(name: string/);
  assert.match(driver, /prepare\(profile: ParsedNodeProfile\)/);
});

test('root report records wire cursor and frame shapes', () => {
  const report = readFileSync('etc/index.api.md', 'utf8');
  assert.match(report, /interface IRequest\s*\{/);
  assert.match(report, /type IFrame\s*=/);
  assert.doesNotMatch(report, /ae-forgotten-export.*(?:openings|reasons)/);
});

test('root report records LXD options and inherited template options', () => {
  const report = readFileSync('etc/index.api.md', 'utf8');
  assert.match(report, /interface ScopedLxdDriverOptions\s*\{/);
  assert.match(report, /type AmbientLxdDriverOptions\s*=/);
  assert.match(report, /interface RemoteOptions\s*\{/);
});

test('the Check job runs the API gate', () => {
  const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
  const checkJob = workflow.split('\n  check:')[1]?.split('\n  pack-smoke:')[0];
  assert.ok(checkJob, 'Check job must exist');
  assert.match(checkJob, /- run: npm run check:api/);
});

test('API Extractor rejects an outdated report in CI mode', () => {
  const root = mkdtempSync(join(tmpdir(), 'api-report-'));
  try {
    mkdirSync(join(root, 'etc'));
    writeFileSync(join(root, 'package.json'), '{"name":"fixture","version":"1.0.0"}');
    writeFileSync(join(root, 'tsconfig.json'), '{"compilerOptions":{"skipLibCheck":true}}');
    writeFileSync(
      join(root, 'index.d.ts'),
      '/** A value. @public */\nexport declare const value: string;\n',
    );
    const config = {
      projectFolder: root,
      mainEntryPointFilePath: join(root, 'index.d.ts'),
      apiReport: { enabled: true, reportFileName: 'index.api.md' },
      docModel: { enabled: false },
      dtsRollup: { enabled: false },
      tsdocMetadata: { enabled: false },
    };
    writeFileSync(join(root, 'api-extractor.json'), JSON.stringify(config));
    const generated = spawnSync(
      process.execPath,
      [
        resolve('node_modules/@microsoft/api-extractor/bin/api-extractor'),
        'run',
        '--local',
        '--config',
        join(root, 'api-extractor.json'),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(generated.status, 0, generated.stdout + generated.stderr);
    const clean = spawnSync(
      process.execPath,
      [
        resolve('node_modules/@microsoft/api-extractor/bin/api-extractor'),
        'run',
        '--config',
        join(root, 'api-extractor.json'),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    writeFileSync(
      join(root, 'index.d.ts'),
      '/** A value. @public */\nexport declare const value: number;\n',
    );
    const result = spawnSync(
      process.execPath,
      [
        resolve('node_modules/@microsoft/api-extractor/bin/api-extractor'),
        'run',
        '--config',
        join(root, 'api-extractor.json'),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, /changed the API signature/);
    writeFileSync(join(root, 'index.d.ts'), 'export {};\n');
    const removed = spawnSync(
      process.execPath,
      [
        resolve('node_modules/@microsoft/api-extractor/bin/api-extractor'),
        'run',
        '--config',
        join(root, 'api-extractor.json'),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(removed.status, 1);
    assert.match(removed.stdout + removed.stderr, /changed the API signature/);
    writeFileSync(
      join(root, 'index.d.ts'),
      '/** A value. @public */\nexport declare const value: string;\n/** Another value. @public */\nexport declare const other: boolean;\n',
    );
    const added = spawnSync(
      process.execPath,
      [
        resolve('node_modules/@microsoft/api-extractor/bin/api-extractor'),
        'run',
        '--config',
        join(root, 'api-extractor.json'),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(added.status, 1);
    assert.match(added.stdout + added.stderr, /changed the API signature/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
