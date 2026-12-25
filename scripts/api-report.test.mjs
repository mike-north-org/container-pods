/** The API gate covers every published TypeScript entry point. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import process from 'node:process';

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
      pkg.scripts['check:api'].includes(`--config api-extractor.${name}.json`),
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
