/** @see https://man7.org/linux/man-pages/man5/proc.5.html
 * @see https://www.kernel.org/doc/html/latest/filesystems/proc.html */
import { expect, it } from 'vitest';
import {
  parseProcStat,
  parseMeminfo,
  parseProcPidStat,
  parseBootTime,
  parseVmStat,
  readNode,
  utilization,
  detectContainer,
} from '../../src/readers.js';
import type { Exec } from '../../src/exec.js';

it('preserves counters and rejects malformed CPU rows', () => {
  expect(parseProcStat('cpu 9007199254740993 0 0 1\n')[0]?.ticks[0]).toBe(9007199254740993n);
  expect(() => parseProcStat('cpu x 0 0 1')).toThrow('Invalid /proc/stat');
});
it('preserves available memory and rejects malformed values', () => {
  expect(parseMeminfo('MemTotal: 9007199254740992 kB\n')).toEqual({
    MemTotal: 9223372036854775808n,
  });
  expect(() => parseMeminfo('MemTotal: nope kB')).toThrow('Invalid /proc/meminfo');
});
it('parses process identity including parentheses in comm', () => {
  expect(parseProcPidStat('42 (a (b)) S 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 99')).toEqual({
    pid: 42n,
    comm: 'a (b)',
    state: 'S',
    ppid: 1n,
    startTime: 99n,
  });
  expect(() => parseProcPidStat('broken')).toThrow('Invalid /proc/pid/stat');
});
it('parses boot time and vm page counts', () => {
  expect(parseBootTime('btime 123\n')).toBe(123n);
  expect(parseBootTime('cpu 1 2 3 4')).toBeUndefined();
  expect(() => parseBootTime('btime nope')).toThrow('Invalid /proc/stat');
  expect(
    parseVmStat('Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages active: 2.\n'),
  ).toEqual({ 'Pages active': 8192n });
  expect(() => parseVmStat('bad')).toThrow('Invalid vm_stat');
});
it('reads through the supplied exec and reports missing fields', async () => {
  const calls: string[] = [];
  const exec: Exec = (request) => {
    calls.push(request.command);
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout: 'STAT\ncpu 1 0 0 3\nMEM\nMemTotal: 4 kB\nEND\n',
    });
  };
  const reading = await readNode(exec, { clock: () => 12 });
  expect(calls).toEqual(['sh']);
  expect(reading.at).toBe(12);
  expect(reading.memory.MemAvailable).toBeUndefined();
  expect(reading.unknowns).toContain('MemAvailable');
  expect(Object.isFrozen(reading)).toBe(true);
});
it('omits reset and changed CPUs in derived fractions', () => {
  const reading = (s: string) => ({ at: 0, cpu: parseProcStat(s), memory: {}, unknowns: [] });
  const before = reading('cpu 1 0 0 1\ncpu0 1 0 0 1\ncpu1 3 0 0 3');
  const after = reading('cpu 2 0 0 2\ncpu0 2 0 0 2\ncpu2 1 0 0 1');
  expect(utilization(before, after)).toEqual({ aggregate: 0.5, perCpu: { cpu0: 0.5 } });
  expect(utilization(before, reading('cpu 0 0 0 0\ncpu0 0 0 0 0')).aggregate).toBeUndefined();
});
it('does not infer bare metal from unreadable markers', async () => {
  const exec: Exec = () => Promise.resolve({ exitCode: 1, signal: null, stderr: '', stdout: '' });
  expect(await detectContainer(exec)).toEqual({ markers: [], unknowns: ['markers'] });
});

it('retains memory when CPU source is unavailable', async () => {
  const exec: Exec = () =>
    Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout: 'STAT\nUNAVAILABLE\nMEM\nMemAvailable: 7 kB\nEND\n',
    });
  const reading = await readNode(exec, { clock: () => 1 });
  expect(reading.memory.MemAvailable).toBe(7168n);
  expect(reading.unknowns).toContain('cpu');
});

it('reports a container environment marker without imposing a conclusion', async () => {
  const exec: Exec = () =>
    Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout: 'SOURCE /proc/1/environ\ncontainer=lxc\0PATH=/bin\nSOURCE /proc/1/cgroup\n0::/\n',
    });
  expect(await detectContainer(exec)).toMatchObject({ markers: ['container=lxc'], kind: 'lxc' });
});
