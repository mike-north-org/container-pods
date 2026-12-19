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
  ['intel', 4096],
  ['apple-silicon', 16384],
] as const)('converts %s vm_stat pages', (architecture, size) => {
  const fixture = readFileSync(
    new URL(`../fixtures/vm-stat-${architecture}.txt`, import.meta.url),
    'utf8',
  );
  expect(parseVmStat(fixture)).toEqual({
    'Pages free': BigInt(size) * 2n,
    'Pages active': BigInt(size) * 3n,
  });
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
