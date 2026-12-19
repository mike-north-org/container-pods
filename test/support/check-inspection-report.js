/** Require the combined readiness case to pass, including when Vitest exits zero for skips. */
import { readFile } from 'node:fs/promises';
import process from 'node:process';

const path = process.argv[2];
if (!path) throw new Error('Expected a Vitest JSON report path');
const report = JSON.parse(await readFile(path, 'utf8'));
const expected = 'observes a usable interpreter and a missing interpreter on the same root';
const cases = report.testResults.flatMap((suite) => suite.assertionResults);
if (
  report.success !== true ||
  !cases.some((entry) => entry.fullName === expected && entry.status === 'passed')
) {
  throw new Error('The combined bare inspection case did not pass');
}
