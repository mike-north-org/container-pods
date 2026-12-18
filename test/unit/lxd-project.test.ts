import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { Exec, ExecRequest } from '../../src/exec.js';

it('targets the selected project for state reads and unfreeze', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: '{"status":"Frozen"}',
      stderr: '',
    });
  };
  const driver = createLxdDriver({ exec, project: 'project a', canStart: () => true });
  await driver.resume('ctr-1');
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    expect(call.args).toContain('--project');
    expect(call.args).toContain('project a');
    expect(call.args).toContain('/1.0/instances/ctr-1/state?project=project%20a');
  }
});

it('unfreezes only the selected project when names coincide', async () => {
  const states: Record<string, string> = { default: 'Frozen', 'project-a': 'Frozen' };
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    const project = args[3] ?? '';
    const path = args[5] ?? '';
    const selected = new URL(path, 'http://localhost').searchParams.get('project') ?? 'default';
    if (project !== 'project-a') throw new Error('Incorrect CLI project');
    if (args.includes('PUT')) states[selected] = 'Running';
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({ status: states[selected] }),
      stderr: '',
    });
  };
  const driver = createLxdDriver({ exec, project: 'project-a', canStart: () => true });
  await driver.resume('ctr-1');
  expect(states).toEqual({ default: 'Frozen', 'project-a': 'Running' });
});

it('reads resource counters from the selected project', async () => {
  const exec: Exec = (request) => {
    const path = request.args?.[5] ?? '';
    const project = new URL(path, 'http://localhost').searchParams.get('project') ?? 'default';
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({
        status: 'Running',
        cpu: { usage: project === 'project-a' ? 7 : 99 },
      }),
      stderr: '',
    });
  };
  const driver = createLxdDriver({ exec, project: 'project-a', canStart: () => true });
  expect(await driver.samples('ctr-1')).toEqual({ cpuNanoseconds: 7 });
});
