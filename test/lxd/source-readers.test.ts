/** Linux procfs integration verifies units and executor namespace observations. */
import { expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createLocalExec, type Exec } from '../../src/exec.js';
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

it('observes the explicitly selected guest process and mount view', async () => {
  const local = createLocalExec();
  const name = `ctp-read-${randomBytes(4).toString('hex')}`;
  const image = process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04';
  const lxc = (args: string[]) => local({ command: 'lxc', args });
  try {
    expect((await lxc(['launch', image, name])).exitCode).toBe(0);
    const start = await lxc([
      'exec',
      name,
      '--',
      'sh',
      '-c',
      'container=reader-marker unrelated=private-value sleep 120 </dev/null >/dev/null 2>&1 & echo $!',
    ]);
    expect(start.exitCode).toBe(0);
    const pid = BigInt(start.stdout.trim());
    const rawMount = await lxc(['exec', name, '--', 'cat', `/proc/${String(pid)}/mountinfo`]);
    expect(rawMount.exitCode).toBe(0);
    let filtered = '';
    const guestPaths: string[] = [];
    const guest: Exec = async (request) => {
      guestPaths.push(request.args?.at(-1) ?? '');
      const result = await lxc(['exec', name, '--', request.command, ...(request.args ?? [])]);
      if (request.args?.at(-1) === `/proc/${String(pid)}/environ`) filtered = result.stdout;
      return result;
    };
    const evidence = await readContainerEvidence(guest, {
      environmentPids: [pid, 999999999n],
      mountInfoPid: pid,
    });
    expect(guestPaths).toContain(`/proc/${String(pid)}/mountinfo`);
    expect(guestPaths).not.toContain('/proc/self/mountinfo');
    expect(filtered).toBe('container=reader-marker\0');
    expect(evidence).toContainEqual({
      source: 'process-env',
      path: `/proc/${String(pid)}/environ`,
      status: 'complete',
      values: ['reader-marker'],
    });
    expect(evidence).toContainEqual({
      source: 'process-env',
      path: '/proc/999999999/environ',
      status: 'unavailable',
      values: [],
    });
    expect(evidence).toContainEqual({
      source: 'mountinfo',
      path: `/proc/${String(pid)}/mountinfo`,
      status: 'complete',
      values: rawMount.stdout.trimEnd().split('\n'),
    });
  } finally {
    await lxc(['delete', '--force', name]);
  }
});
