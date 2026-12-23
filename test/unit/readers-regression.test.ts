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
      if (path === '/proc/sys/kernel/random/boot_id')
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: '01234567-89ab-cdef-0123-456789abcdef\n',
        });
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
        expect(calls).toEqual(['/proc/stat', '/proc/meminfo', '/proc/sys/kernel/random/boot_id']);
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
    const isProc = req.command === 'cat';
    const path = isProc
      ? req.args?.at(-1)
      : req.args?.[0] === '/'
        ? '/.dockerenv'
        : '/run/.containerenv';
    expect(req.command).toBe(isProc ? 'cat' : 'find');
    expect(req.args).toEqual(
      isProc
        ? ['--', path]
        : [
            path === '/.dockerenv' ? '/' : '/run/',
            '-mindepth',
            '1',
            '-maxdepth',
            '1',
            '-name',
            path === '/.dockerenv' ? '.dockerenv' : '.containerenv',
            '-print',
          ],
    );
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
        path === '/.dockerenv'
          ? '/.dockerenv\n'
          : path === '/proc/1/environ'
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
it.each([
  { status: 0, stdout: '', markers: [], unknowns: [] },
  { status: 0, stdout: '/.dockerenv\n', markers: ['/.dockerenv'], unknowns: [] },
  { status: 1, stdout: '', markers: [], unknowns: ['/.dockerenv'] },
  { status: 2, stdout: '/.dockerenv\n', markers: [], unknowns: ['/.dockerenv'] },
  { status: null, stdout: '', markers: [], unknowns: ['/.dockerenv'] },
  { status: 0, stdout: 'unexpected\n', markers: [], unknowns: ['/.dockerenv'] },
])(
  'distinguishes sentinel listing outcomes: $status $stdout',
  async ({ status, stdout, markers, unknowns }) => {
    const exec: Exec = (req) =>
      Promise.resolve({
        exitCode: req.command === 'find' && req.args?.[0] === '/' ? status : 0,
        signal: null,
        stderr: '',
        stdout: req.command === 'find' && req.args?.[0] === '/' ? stdout : '',
      });
    expect(await readContainerMarkers(exec)).toEqual({
      markers,
      cgroups: [],
      unknowns,
    });
  },
);

it('observes a marker beneath a symlinked parent', async () => {
  const exec: Exec = (req) =>
    Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout: req.command === 'find' && req.args?.[0] === '/run/' ? '/run/.containerenv\n' : '',
    });
  expect(await readContainerMarkers(exec)).toEqual({
    markers: ['/run/.containerenv'],
    unknowns: [],
    cgroups: [],
  });
});

it.each(['/proc/stat', '/proc/meminfo'])(
  'continues node reads after %s rejects',
  async (failed) => {
    const calls: string[] = [];
    const exec: Exec = (req) => {
      const path = req.args?.[1] ?? '';
      calls.push(path);
      if (path === failed) return Promise.reject(new Error('launch'));
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: path === '/proc/stat' ? 'cpu 1 2 3 4\n' : 'MemTotal: 4 kB\n',
      });
    };
    const result = await readNode(exec, {
      clock: () => {
        expect(calls).toEqual(['/proc/stat', '/proc/meminfo', '/proc/sys/kernel/random/boot_id']);
        return 42;
      },
    });
    expect(result.unknowns).toContain(failed);
    expect(result.at).toBe(42);
    if (failed === '/proc/stat') expect(result.memory.MemTotal).toBe(4096n);
    else expect(result.cpu[0]?.ticks).toEqual([1n, 2n, 3n, 4n]);
  },
);

it.each(['/.dockerenv', '/run/.containerenv', '/proc/1/environ', '/proc/1/cgroup'])(
  'continues marker probes after %s rejects',
  async (failed) => {
    const calls: string[] = [];
    const exec: Exec = (req) => {
      const path =
        req.command === 'find'
          ? req.args?.[0] === '/'
            ? '/.dockerenv'
            : '/run/.containerenv'
          : (req.args?.[1] ?? '');
      calls.push(path);
      if (path === failed) return Promise.reject(new Error('launch'));
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout:
          path === '/proc/1/environ'
            ? 'container=lxc\0'
            : path === '/proc/1/cgroup'
              ? '0::/example\n'
              : '',
      });
    };
    const result = await readContainerMarkers(exec);
    expect(calls).toEqual([
      '/.dockerenv',
      '/run/.containerenv',
      '/proc/1/environ',
      '/proc/1/cgroup',
    ]);
    expect(result.unknowns).toEqual([failed]);
    if (failed !== '/proc/1/environ') expect(result.markers).toContain('container=lxc');
    if (failed !== '/proc/1/cgroup') expect(result.cgroups).toEqual(['0::/example']);
  },
);
