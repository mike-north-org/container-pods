/** Exercise node observation through a real local executor on macOS. */
import { expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { readMacosNode } from '../../src/readers.js';

it('reads plausible host capacity and raw usage', async () => {
  const python = process.env.BARE_TEST_PYTHON;
  if (!python) throw new Error('BARE_TEST_PYTHON is required');
  const exec = createLocalExec();
  const result = await readMacosNode(exec, { python, clock: Date.now });
  const independent = await exec({ command: '/usr/sbin/sysctl', args: ['-n', 'hw.memsize'] });
  expect(independent.exitCode).toBe(0);
  expect(result.totalMemory).toBe(BigInt(independent.stdout.trim()));
  expect(result.logicalCpuCount).toBeGreaterThan(0n);
  expect(result.totalMemory).toBeGreaterThanOrEqual(4n * 1024n ** 3n);
  if (process.env.BARE_TEST_GITHUB_MACOS_RUNNER === '1') {
    // GitHub's public macos-latest runner is advertised with 7 GB of memory.
    expect(result.totalMemory).toBeGreaterThanOrEqual(6n * 1024n ** 3n);
    expect(result.totalMemory).toBeLessThanOrEqual(7n * 1024n ** 3n);
  }
  expect(result.cpuTicks).toBeDefined();
  expect(result.pages['Pages free']).toBeDefined();
  expect(result.pages.Pageins).toBeDefined();
  expect(result.pages.Pageouts).toBeDefined();
  expect(result.pages.Compressions).toBeDefined();
  expect(result.pages.Decompressions).toBeDefined();
  expect(result.pages.Swapins).toBeDefined();
  expect(result.pages.Swapouts).toBeDefined();
  const vm = await exec({ command: '/usr/bin/vm_stat' });
  expect(vm.exitCode).toBe(0);
  for (const name of [
    'Pages tagged',
    'Pages tagged resident',
    'Pages tagged compressed',
    'Pages tag-storage',
    'Pages tag-storage holding tags',
    'Pages tag-storage free',
    'Pages tag-storage non-tag pageable',
    'Pages tag-storage non-tag wired',
    'Tagged compressions',
    'Tagged decompressions',
  ]) {
    if (vm.stdout.split('\n').some((line) => line.startsWith(`${name}:`)))
      expect(result.pages[name]).toBeDefined();
  }
});
