/** Exercise node observation through a real local executor on macOS. */
import { expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { readMacosNode } from '../../src/readers.js';

it('reads plausible host capacity and raw usage', async () => {
  const python = process.env.BARE_TEST_PYTHON;
  if (!python) throw new Error('BARE_TEST_PYTHON is required');
  const result = await readMacosNode(createLocalExec(), { python, clock: Date.now });
  expect(result.logicalCpuCount).toBeGreaterThan(0n);
  expect(result.totalMemory).toBeGreaterThanOrEqual(4n * 1024n ** 3n);
  if (process.env.CI) expect(result.totalMemory).toBeLessThanOrEqual(16n * 1024n ** 3n);
  expect(result.cpuTicks).toBeDefined();
  expect(result.pages['Pages free']).toBeDefined();
});
