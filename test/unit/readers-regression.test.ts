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
  const x = reading('cpu 9007199254740993 0 0 1 0 0 0 0 3 4\ncpu0 1 0 0 1');
  const y = reading('cpu 9007199254740994 0 0 2 0 0 0 0 5 7\ncpu0 2 0 0 2');
  expect(cpuDeltas(x, y).aggregate).toEqual([1n, 0n, 0n, 1n, 0n, 0n, 0n, 0n, 2n, 3n]);
  expect(cpuDeltas({ ...x, unknowns: ['/proc/stat'] }, y)).toEqual({
    perCpu: { cpu0: [1n, 0n, 0n, 1n] },
  });
  expect(cpuDeltas(x, { ...y, unknowns: ['/proc/stat'] }).aggregate).toBeUndefined();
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
  expect(() => parseProcPidStat(`42 (a) S ${tail.replace('1 0', '1\n0')}`)).toThrow(
    ReaderFormatError,
  );
  expect(() => parseProcPidStat(`42 (a) S ${tail.replace('1 0 0 0 0 0', '1 0 0 0 0 -1')}`)).toThrow(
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
          ? `cpu 1 0 0 3\nMEM\n${statPartial ? 'cpu1 1 2' : ''}`
          : `MemTotal: 4 kB\nMemAvailable: 2 kB\n${statPartial ? '' : 'SwapTotal: 7 kB'}`,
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
    const path = req.args?.at(-1);
    const isProc = path?.startsWith('/proc/');
    expect(req.command).toBe(isProc ? 'cat' : 'test');
    expect(req.args).toEqual(isProc ? ['--', path] : ['-e', path]);
    return Promise.resolve({
      exitCode:
        path === '/.dockerenv'
          ? 0
          : path === '/run/.containerenv'
            ? 2
            : path === '/proc/1/environ'
              ? 1
              : 0,
      signal: null,
      stderr: '',
      stdout:
        path === '/proc/1/environ'
          ? 'X=/.dockerenv\ncontainer=fake\0container=lxc\0container=partial'
          : path === '/proc/1/cgroup'
            ? '0::/system.slice/docker-backup.service\n'
            : '',
    });
  };
  expect(await readContainerMarkers(exec)).toEqual({
    markers: ['/.dockerenv', 'container=lxc'],
    unknowns: ['/run/.containerenv', '/proc/1/environ'],
    cgroups: ['0::/system.slice/docker-backup.service'],
  });
});
it('treats a negative existence result as absent and a signal as unknown', async () => {
  const exec: Exec = (req) =>
    Promise.resolve({
      exitCode:
        req.args?.at(-1) === '/.dockerenv'
          ? 1
          : req.args?.at(-1) === '/run/.containerenv'
            ? null
            : 0,
      signal: null,
      stderr: '',
      stdout: '',
    });
  expect(await readContainerMarkers(exec)).toEqual({
    markers: [],
    cgroups: [],
    unknowns: ['/run/.containerenv'],
  });
});
