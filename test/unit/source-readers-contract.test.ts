/** Source observations preserve evidence even when it cannot be used as a delta. */
import { expect, it } from 'vitest';
import {
  observeProcStat,
  parseProcPidStat,
  readNodeSources,
  readContainerEvidence,
} from '../../src/readers.js';
import type { Exec } from '../../src/exec.js';

it('preserves malformed, duplicate, short and surplus CPU fields in source order', () => {
  expect(observeProcStat('cpu 0 bad 2 3 4\ncpu0 1 2\ncpu0 5 6 7 8\ncpuX 1 2 3 4\n')).toEqual([
    {
      name: 'cpu',
      counters: [{ ticks: 0n }, { invalid: 'bad' }, { ticks: 2n }, { ticks: 3n }, { ticks: 4n }],
      issues: ['invalid-counter'],
    },
    { name: 'cpu0', counters: [{ ticks: 1n }, { ticks: 2n }], issues: ['short-row'] },
    {
      name: 'cpu0',
      counters: [{ ticks: 5n }, { ticks: 6n }, { ticks: 7n }, { ticks: 8n }],
      issues: ['duplicate-name'],
    },
    {
      name: 'cpuX',
      counters: [{ ticks: 1n }, { ticks: 2n }, { ticks: 3n }, { ticks: 4n }],
      issues: ['invalid-name'],
    },
  ]);
});

it('timestamps CPU receipt before dispatching memory and preserves partial CPU rows', async () => {
  const events: string[] = [];
  const exec: Exec = (request) => {
    const path = request.args?.at(-1) ?? '';
    events.push(path);
    return Promise.resolve({
      exitCode: 1,
      signal: null,
      stderr: '',
      stdout: path === '/proc/stat' ? 'cpu 0 1 2 3\ncpu0 1' : '',
    });
  };
  const result = await readNodeSources(exec, {
    wallClockMs: () => {
      events.push('wall');
      return 4;
    },
    monotonicClockNs: () => {
      events.push('monotonic');
      return 5n;
    },
  });
  expect(events).toEqual(['/proc/stat', 'wall', 'monotonic', '/proc/meminfo']);
  expect(result.cpu).toMatchObject({
    status: 'partial',
    completedAt: { wallMs: 4, monotonicNs: 5n },
    rows: [{ name: 'cpu' }],
  });
  expect(result.memory.status).toBe('unavailable');
});

it('rejects invalid selected process IDs before collecting evidence', async () => {
  let calls = 0;
  const exec: Exec = () => {
    calls++;
    throw new Error('unexpected');
  };
  await expect(readContainerEvidence(exec, { environmentPids: [0n] })).rejects.toThrow(TypeError);
  expect(calls).toBe(0);
});

it('preserves complete filtered environment records from a partial read', async () => {
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    const environment = args.some((arg) => arg.includes('/proc/42/environ'));
    if (environment) expect(request.command).not.toBe('cat');
    return Promise.resolve({
      exitCode: environment ? 1 : 0,
      signal: null,
      stderr: '',
      stdout: environment ? 'container=one\0container=two\0container=trunc' : '',
    });
  };
  const result = await readContainerEvidence(exec, { environmentPids: [42n] });
  expect(result).toContainEqual({
    source: 'process-env',
    path: '/proc/42/environ',
    status: 'partial',
    values: ['one', 'two'],
  });
  expect(result).toContainEqual({
    source: 'cgroup',
    path: '/proc/1/cgroup',
    status: 'complete',
    values: [],
  });
  expect(result).toContainEqual({
    source: 'process-env',
    path: '/proc/1/environ',
    status: 'complete',
    values: [],
  });
});

it('retains CPU evidence when memory is malformed and propagates cancellation', async () => {
  const exec: Exec = (request) =>
    Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout: request.args?.at(-1) === '/proc/stat' ? 'cpu 0 1 2 3\n' : 'MemTotal: bad\n',
    });
  const clocks = { wallClockMs: () => 1, monotonicClockNs: () => 2n };
  const result = await readNodeSources(exec, clocks);
  expect(result.cpu.rows).toHaveLength(1);
  expect(result.memory.status).toBe('malformed');
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  await expect(readNodeSources(exec, { ...clocks, signal: controller.signal })).rejects.toThrow(
    'cancelled',
  );
});

it('rejects malformed RSS while accepting a truncated process record', () => {
  const tail = '1 0 0 0 0 0 0 0 0 0 7 9 0 0 0 0 0 0 99';
  expect(parseProcPidStat(`42 (x) S ${tail}`).rssPages).toBeUndefined();
  expect(() => parseProcPidStat(`42 (x) S ${tail} 0 bad`)).toThrow();
});

it('reports unreadable sources and preserves complete mountinfo records', async () => {
  const exec: Exec = (request) => {
    const path = request.args?.at(-1) ?? '';
    if (path === '/proc/1/environ') return Promise.reject(new Error('denied'));
    if (path === '/proc/self/mountinfo')
      return Promise.resolve({
        exitCode: 1,
        signal: null,
        stderr: '',
        stdout: '1 2 0:1 / /a\\040b rw - tmpfs tmpfs rw\npartial',
      });
    if (request.command === 'find')
      return Promise.resolve({ exitCode: 1, signal: null, stderr: '', stdout: '' });
    return Promise.resolve({ exitCode: 0, signal: null, stderr: '', stdout: '' });
  };
  const evidence = await readContainerEvidence(exec, { environmentPids: [] });
  expect(evidence).toContainEqual({ source: 'sentinel', path: '/.dockerenv', status: 'unknown' });
  expect(evidence).toContainEqual({
    source: 'process-env',
    path: '/proc/1/environ',
    status: 'unavailable',
    values: [],
  });
  expect(evidence).toContainEqual({
    source: 'mountinfo',
    path: '/proc/self/mountinfo',
    status: 'partial',
    values: ['1 2 0:1 / /a\\040b rw - tmpfs tmpfs rw'],
  });
});

it('keeps duplicate and empty NUL-framed environment values', async () => {
  const exec: Exec = (request) =>
    Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout:
        request.args?.at(-1) === '/proc/1/environ' ? 'container=x\0container=\0container=x\0' : '',
    });
  const evidence = await readContainerEvidence(exec, { environmentPids: [1n] });
  expect(evidence.filter((item) => item.path === '/proc/1/environ')).toEqual([
    { source: 'process-env', path: '/proc/1/environ', status: 'complete', values: ['x', '', 'x'] },
  ]);
});

it('exposes process user and system ticks and optional signed RSS pages', () => {
  const row = '42 (a (b)) S 1 0 0 0 0 0 0 0 0 0 7 9 0 0 0 0 0 0 99 123 -2';
  expect(parseProcPidStat(row)).toMatchObject({
    userTicks: 7n,
    systemTicks: 9n,
    startTime: 99n,
    rssPages: -2n,
  });
});
