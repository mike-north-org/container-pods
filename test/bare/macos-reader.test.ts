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
  if (process.env.CI) {
    // GitHub's public macos-latest runner is advertised with 7 GB of memory.
    expect(result.totalMemory).toBeGreaterThanOrEqual(6n * 1024n ** 3n);
    expect(result.totalMemory).toBeLessThanOrEqual(7n * 1024n ** 3n);
  }
  expect(result.cpuTicks).toBeDefined();
  expect(result.pages['Pages free']).toBeDefined();
  expect(result.pages.Pageins).toBeDefined();
  expect(result.pages.Swapins).toBeDefined();
  expect(result.pages.Swapouts).toBeDefined();
});
