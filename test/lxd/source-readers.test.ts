/** Linux procfs integration verifies units and executor namespace observations. */
import { expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { parseProcPidStat, readContainerEvidence } from '../../src/readers.js';

it('reads process counters and evidence from the local procfs view', async () => {
  const exec = createLocalExec();
  const result = await exec({ command: 'cat', args: ['--', `/proc/${String(process.pid)}/stat`] });
  expect(result.exitCode).toBe(0);
  const stat = parseProcPidStat(result.stdout);
  const suffix = result.stdout
    .slice(result.stdout.lastIndexOf(') ') + 2)
    .trim()
    .split(/\s+/);
  expect(stat.pid).toBe(BigInt(process.pid));
  expect(stat.userTicks).toBe(BigInt(suffix[11] ?? ''));
  expect(stat.systemTicks).toBe(BigInt(suffix[12] ?? ''));
  expect(stat.rssPages).toBe(BigInt(suffix[21] ?? ''));
  const evidence = await readContainerEvidence(exec, {
    environmentPids: [BigInt(process.pid)],
    mountInfoPid: BigInt(process.pid),
  });
  expect(evidence).toContainEqual(
    expect.objectContaining({ source: 'mountinfo', status: 'complete' }),
  );
  expect(evidence).toContainEqual(
    expect.objectContaining({ source: 'process-env', status: 'complete' }),
  );
});
