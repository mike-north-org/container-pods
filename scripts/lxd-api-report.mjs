/** Generate and compare the LXD declaration report with its metadata contract. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { annotateLxdReport } from './lxd-api-contract.mjs';

const directory = mkdtempSync(join(tmpdir(), 'lxd-api-report-'));
try {
  const config = JSON.parse(readFileSync('api-extractor.index.json', 'utf8'));
  config.projectFolder = resolve('.');
  config.mainEntryPointFilePath = resolve('dist/index.d.ts');
  config.apiReport.reportFolder = directory;
  config.apiReport.reportTempFolder = directory;
  const configPath = join(directory, 'api-extractor.json');
  writeFileSync(join(directory, 'package.json'), readFileSync('package.json'));
  writeFileSync(configPath, JSON.stringify(config));
  const result = spawnSync('npx', ['api-extractor', 'run', '--local', '--config', configPath], {
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  const report = annotateLxdReport(readFileSync(join(directory, 'index.api.md'), 'utf8'));
  if (process.argv.includes('--update')) writeFileSync('etc/index.api.md', report);
  else if (readFileSync('etc/index.api.md', 'utf8') !== report)
    throw new Error('LXD API report is out of date');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
