/** @see https://man7.org/linux/man-pages/man5/proc.5.html
 * @see https://www.kernel.org/doc/html/latest/filesystems/proc.html */
import { expect, it } from 'vitest';
import {
  cpuDeltas,
  parseProcStat,
  parseMeminfo,
  parseProcPidStat,
  parseVmStat,
  readNode,
  readContainerMarkers,
  ReaderFormatError,
} from '../../src/readers.js';
import type { Exec } from '../../src/exec.js';

it('preserves all CPU columns and precise deltas, and omits changed or reset CPUs', () => {
  const reading = (s: string) => ({ at: 0, cpu: parseProcStat(s), memory: {}, unknowns: [] });
  const a = reading('cpu 1 0 0 1 0 0 0 0 0 0\ncpu0 1 0 0 1\ncpu1 1 0 0 1');
  const b = reading(
    'cpu 9007199254740994 0 0 2 0 0 0 0 2 3\ncpu0 9007199254740994 0 0 2\ncpu2 1 0 0 1',
  );
  expect(cpuDeltas(a, b)).toEqual({ perCpu: { cpu0: [9007199254740993n, 0n, 0n, 1n] } });
  expect(
    cpuDeltas(a, reading('cpu 0 2 0 2 0 0 0 0 0 0\ncpu0 0 2 0 2\ncpu1 2 0 0 2')).aggregate,
  ).toBeUndefined();
  expect(parseProcStat('cpu 1 2 3 4 5 6 7 8 9 10')[0]?.ticks).toHaveLength(10);
  expect(() => parseProcStat('cpu x 0 0 1')).toThrow(ReaderFormatError);
});
it('validates tracked memory and process fields', () => {
  expect(parseMeminfo('MemTotal: 9007199254740993 kB\nOther: x')).toEqual({
    MemTotal: 9007199254740993n * 1024n,
  });
  expect(() => parseMeminfo('MemTotal 7 kB')).toThrow(ReaderFormatError);
  const tail = '1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 99';
  expect(parseProcPidStat(`42 (a\n(b)) S ${tail}`).comm).toBe('a\n(b)');
  expect(() => parseProcPidStat(`42 (a) ? ${tail}`)).toThrow(ReaderFormatError);
  expect(() => parseProcPidStat(`42 (a) S ${tail.replace('1 0', '1 x')}`)).toThrow(
    ReaderFormatError,
  );
});
it('validates the vm header and retains all page fields', () => {
  expect(
    parseVmStat(
      'Mach Virtual Memory Statistics: (page size of 4096 bytes)\nFile-backed pages: 2.\nAnonymous pages: 3.\n',
    ),
  ).toEqual({ 'File-backed pages': 8192n, 'Anonymous pages': 12288n });
  expect(() => parseVmStat('junk page size of 4096 bytes')).toThrow(ReaderFormatError);
});
it.each([true, false])(
  'retains complete rows across independent partial reads: %s',
  async (statPartial) => {
    const calls: string[] = [];
    const exec: Exec = (req) => {
      expect(req.command).toBe('cat');
      expect(req.args?.[0]).toBe('--');
      const path = req.args?.[1] ?? '';
      expect(req.args).toEqual(['--', path]);
      calls.push(path);
      const stat = path === '/proc/stat';
      expect(stat || path === '/proc/meminfo').toBe(true);
      return Promise.resolve({
        exitCode: stat === statPartial ? 1 : 0,
        signal: null,
        stderr: '',
        stdout: stat
          ? 'cpu 1 0 0 3\nMEM\ntruncated'
          : 'MemTotal: 4 kB\nMemAvailable: 2 kB\ntruncated',
      });
    };
    const reading = await readNode(exec, {
      clock: () => {
        expect(calls).toEqual(['/proc/stat', '/proc/meminfo']);
        return 12;
      },
    });
    expect(reading.cpu[0]?.ticks).toEqual([1n, 0n, 0n, 3n]);
    expect(reading.memory).toEqual({ MemTotal: 4096n, MemAvailable: 2048n });
    expect(reading.unknowns).toEqual([
      statPartial ? '/proc/stat' : '/proc/meminfo',
      'SwapTotal',
      'SwapFree',
    ]);
  },
);
it('separates marker probes and splits environment only on NUL', async () => {
  const exec: Exec = (req) => {
    expect(req.command).toBe('cat');
    expect(req.args?.[0]).toBe('--');
    const path = req.args?.[1];
    expect(req.args).toEqual(['--', path]);
    return Promise.resolve({
      exitCode: path === '/proc/1/environ' ? 0 : 1,
      signal: null,
      stderr: '',
      stdout: path === '/proc/1/environ' ? 'X=/.dockerenv\ncontainer=fake\0container=lxc\0' : '',
    });
  };
  expect(await readContainerMarkers(exec)).toEqual({
    markers: ['container=lxc'],
    unknowns: ['/.dockerenv', '/run/.containerenv', '/proc/1/cgroup'],
  });
});
