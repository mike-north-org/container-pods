import { describe, expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { Exec } from '../../src/exec.js';

describe('LXD resource samples', () => {
  function driver(state: unknown) {
    const exec: Exec = () =>
      Promise.resolve({ exitCode: 0, signal: null, stdout: JSON.stringify(state), stderr: '' });
    return createLxdDriver({ exec, canStart: () => true });
  }

  it('reports available counters and omits unavailable values', async () => {
    expect(
      await driver({
        status: 'Running',
        cpu: { usage: 120 },
        memory: { usage: 0, swap_usage: -1 },
        disk: { root: { usage: 512 }, other: { usage: 0 } },
      }).samples('ctr-1'),
    ).toEqual({ cpuNanoseconds: 120, memoryBytes: 0, diskBytes: { root: 512 } });
  });

  it('omits live counters for a stopped instance', async () => {
    expect(
      await driver({ status: 'Stopped', cpu: { usage: 0 }, memory: { usage: 0 } }).samples('ctr-1'),
    ).toEqual({});
  });

  it('reports configurable mechanisms without duplicates', () => {
    const capabilities = driver({}).capabilities();
    expect(capabilities).toContain('pause');
    expect(new Set(capabilities).size).toBe(capabilities.length);
  });

  it.each([{ cpu: { usage: -2 } }, { memory: { usage: '1' } }, { disk: [] }])(
    'rejects malformed counters',
    async (state) => {
      await expect(driver(state).samples('ctr-1')).rejects.toThrow();
    },
  );
});
