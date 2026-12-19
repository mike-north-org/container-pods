/** macOS observations retain exact counters and report unavailable sources. */
import { expect, it } from 'vitest';
import {
  parseMacosCpuTicks,
  parseVmStat,
  readMacosNode,
  ReaderFormatError,
} from '../../src/readers.js';
import type { Exec } from '../../src/exec.js';
import { readFileSync } from 'node:fs';

it('parses host CPU state ticks without losing integer precision', () => {
  expect(parseMacosCpuTicks('1 2 3 4294967295\n')).toEqual({
    user: 1n,
    system: 2n,
    idle: 3n,
    nice: 4294967295n,
  });
  expect(() => parseMacosCpuTicks('1 2 3')).toThrow(ReaderFormatError);
});

it.each([
  [
    'intel',
    4096,
    {
      'Pages free': 2,
      'Pages active': 3,
      Decompressions: 4,
      Compressions: 5,
      Pageins: 6,
      Pageouts: 7,
      Swapins: 0,
      Swapouts: 1,
    },
  ],
  [
    'apple-silicon',
    16384,
    {
      'Pages free': 1262661,
      'Pages active': 3289761,
      'Pages inactive': 3135103,
      'Pages speculative': 153724,
      'Pages throttled': 0,
      'Pages wired down': 486623,
      'Pages purgeable': 144184,
      'Pages copy-on-write': 184321761,
      'Pages zero filled': 1446676605,
      'Pages reactivated': 494327,
      'Pages purged': 795352,
      'File-backed pages': 2290441,
      'Anonymous pages': 4288147,
      'Pages stored in compressor': 0,
      'Pages occupied by compressor': 0,
      Decompressions: 0,
      Compressions: 0,
      Pageins: 38606547,
      Pageouts: 0,
      Swapins: 0,
      Swapouts: 0,
      'Pages tagged': 271533,
      'Pages tagged resident': 271533,
      'Pages tagged compressed': 0,
      'Pages tag-storage': 262144,
      'Pages tag-storage holding tags': 10255,
      'Pages tag-storage free': 12163,
      'Pages tag-storage non-tag pageable': 224356,
      'Pages tag-storage non-tag wired': 98,
      'Tagged compressions': 0,
      'Tagged decompressions': 0,
    },
  ],
] as const)('converts %s vm_stat pages', (architecture, size, counts) => {
  const fixture = readFileSync(
    new URL(`../fixtures/vm-stat-${architecture}.txt`, import.meta.url),
    'utf8',
  );
  expect(parseVmStat(fixture)).toEqual(
    Object.fromEntries(
      Object.entries(counts).map(([name, count]) => [name, BigInt(count) * BigInt(size)]),
    ),
  );
});

it('reads each source separately and samples the clock last', async () => {
  const outputs = [
    '8\n',
    '17179869184\n',
    '1 2 3 4\n',
    'Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: 2.\n',
  ];
  const calls: string[] = [];
  const exec: Exec = (request) => {
    calls.push(request.command);
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout: outputs[calls.length - 1] ?? '',
    });
  };
  const result = await readMacosNode(exec, {
    python: '/python',
    clock: () => {
      expect(calls).toHaveLength(4);
      return 42;
    },
  });
  expect(result.logicalCpuCount).toBe(8n);
  expect(result.totalMemory).toBe(17179869184n);
  expect(result.cpuTicks).toEqual({ user: 1n, system: 2n, idle: 3n, nice: 4n });
  expect(result.pages['Pages free']).toBe(8192n);
  expect(result.unknowns).toContain('pages.Pages inactive');
  expect(result.at).toBe(42);
});

it('omits failed source values and records unknowns while continuing', async () => {
  const exec: Exec = () => Promise.reject(new Error('unavailable'));
  const result = await readMacosNode(exec, { python: '/python', clock: () => 5 });
  expect(result.logicalCpuCount).toBeUndefined();
  expect(result.totalMemory).toBeUndefined();
  expect(result.cpuTicks).toBeUndefined();
  expect(result.unknowns).toContain('logicalCpuCount');
  expect(result.unknowns).toContain('totalMemory');
  expect(result.unknowns).toContain('cpuTicks');
  expect(result.unknowns).toContain('pages');
});

it('retains documented paging counters and rejects padded labels', () => {
  const header = 'Mach Virtual Memory Statistics: (page size of 4096 bytes)\n';
  expect(
    parseVmStat(
      header +
        'Pageins: 3.\nSwapins: 0.\nTagged compressions: 2.\n"Translation faults": 9.\nBytes of compressed tags: 8.\n',
    ),
  ).toEqual({ Pageins: 12288n, Swapins: 0n, 'Tagged compressions': 8192n });
  expect(() => parseVmStat(header + 'Pages active : 3.\n')).toThrow(ReaderFormatError);
  expect(() => parseVmStat(header + 'Pages  active: 3.\n')).toThrow(ReaderFormatError);
  expect(() => parseVmStat(header + 'Pages active\tfoo: 3.\n')).toThrow(ReaderFormatError);
  expect(() => parseVmStat(header + 'Pages active\u0085foo: 3.\n')).toThrow(ReaderFormatError);
});

it.each([
  { exitCode: 0, stdout: '' },
  { exitCode: 1, stdout: 'Mach Virtual Memory' },
])(
  'validates successful output and handles a truncated failed header: $exitCode',
  async ({ exitCode, stdout }) => {
    let calls = 0;
    const exec: Exec = () => {
      calls++;
      return Promise.resolve({
        exitCode: calls === 4 ? exitCode : 0,
        signal: null,
        stderr: '',
        stdout: calls === 4 ? stdout : calls === 3 ? '1 2 3 4' : '8',
      });
    };
    const reading = readMacosNode(exec, { python: '/python', clock: () => 0 });
    if (exitCode === 0) await expect(reading).rejects.toThrow(ReaderFormatError);
    else {
      const result = await reading;
      expect(result.pages).toEqual({});
      expect(result.unknowns).toContain('pages');
    }
  },
);

it('reports missing MTE rows after an interrupted read', async () => {
  let calls = 0;
  const exec: Exec = () => {
    calls++;
    return Promise.resolve({
      exitCode: calls === 4 ? 1 : 0,
      signal: null,
      stderr: '',
      stdout:
        calls === 4
          ? 'Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages tagged: 2.\nPages tagged resident: 3'
          : calls === 3
            ? '1 2 3 4'
            : '8',
    });
  };
  const result = await readMacosNode(exec, { python: '/python', clock: () => 0 });
  expect(result.pages['Pages tagged']).toBe(8192n);
  expect(result.unknowns).not.toContain('pages.Pages tagged');
  for (const name of [
    'Pages tagged resident',
    'Pages tagged compressed',
    'Pages tag-storage',
    'Pages tag-storage holding tags',
    'Pages tag-storage free',
    'Pages tag-storage non-tag pageable',
    'Pages tag-storage non-tag wired',
  ])
    expect(result.unknowns).toContain(`pages.${name}`);
});

it('retains complete vm rows from a failed read', async () => {
  let calls = 0;
  const exec: Exec = () => {
    calls++;
    return Promise.resolve({
      exitCode: calls === 4 ? 1 : 0,
      signal: null,
      stderr: '',
      stdout:
        calls === 4
          ? 'Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: 2.\nPages active: 3'
          : calls === 3
            ? '1 2 3 4\n'
            : '8\n',
    });
  };
  const result = await readMacosNode(exec, { python: '/python', clock: () => 0 });
  expect(result.pages['Pages free']).toBe(8192n);
  expect(result.unknowns).toContain('pages');
  expect(result.unknowns).toContain('pages.Pages active');
  expect(result.unknowns).not.toContain('pages.Pages free');
  expect(result.unknowns).toContain('pages.Pageins');
});
