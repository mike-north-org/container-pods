import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { withLocalRemote } from '../support/lxd-remote.js';

it('captures the validated project rather than reading mutable options later', async () => {
  const calls: ExecRequest[] = [];
  const options = {
    project: 'first',
    canStart: () => true,
    exec: ((request: ExecRequest) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '[]', stderr: '' });
    }) as Exec,
  };
  options.exec = withLocalRemote(options.exec);
  const driver = createLxdDriver(options);
  options.project = 'second';
  await driver.list();
  expect(calls[0]?.args).toContain('first');
  expect(calls[0]?.args).not.toContain('second');
});

it('targets the selected project for state reads and unfreeze', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: request.args?.includes('list') ? '[]' : '{"status":"Frozen"}',
      stderr: '',
    });
  };
  const driver = createLxdDriver({
    exec: withLocalRemote(exec),
    project: 'project-a',
    canStart: () => true,
  });
  await driver.resume('ctr-1');
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    expect(call.args).not.toContain('--project');
    expect(call.args).toContain('local:/1.0/instances/ctr-1/state?project=project-a');
  }
});

it('unfreezes only the selected project when names coincide', async () => {
  const states: Record<string, string> = { default: 'Frozen', 'project-a': 'Frozen' };
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    if (args.includes('list'))
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '[]', stderr: '' });
    const path = args[3] ?? '';
    const selected = new URL(path, 'http://localhost').searchParams.get('project') ?? 'default';
    if (args.includes('--project')) throw new Error('Query rejects --project');
    if (args.includes('PUT')) states[selected] = 'Running';
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({ status: states[selected] }),
      stderr: '',
    });
  };
  const driver = createLxdDriver({
    exec: withLocalRemote(exec),
    project: 'project-a',
    canStart: () => true,
  });
  await driver.resume('ctr-1');
  expect(states).toEqual({ default: 'Frozen', 'project-a': 'Running' });
});

it('reads resource counters from the selected project', async () => {
  const exec: Exec = (request) => {
    const path = request.args?.[3] ?? '';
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
