import { describe, expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { Exec } from '../../src/exec.js';

describe('LXD resource samples', () => {
  it('ignores malformed CPU on stopped instances while preserving disk', async () => {
    expect(
      await driver({ status: 'Stopped', cpu: 'invalid', disk: { root: { usage: 8 } } }).samples(
        'ctr-1',
      ),
    ).toEqual({ diskBytes: { root: 8 } });
  });
  it('preserves exact CPU counters beyond the safe integer range', async () => {
    const exec: Exec = () =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout:
          '{"status":"Running","cpu":{"usage":9007199254740993},"memory":{"usage":4},"disk":{"root":{"usage":8}}}',
        stderr: '',
      });
    const sample = await createLxdDriver({
      project: 'default',
      exec,
      canStart: () => true,
    }).samples('ctr-1');
    expect(sample).toEqual({
      cpuNanoseconds: 9007199254740993n,
      memoryBytes: 4,
      diskBytes: { root: 8 },
    });
  });

  it('retains memory and disk when CPU is malformed', async () => {
    expect(
      await driver({
        status: 'Running',
        cpu: { usage: 'bad' },
        memory: { usage: 4 },
        disk: { root: { usage: 8 } },
      }).samples('ctr-1'),
    ).toEqual({ memoryBytes: 4, diskBytes: { root: 8 } });
  });

  function driver(state: unknown) {
    const exec: Exec = () =>
      Promise.resolve({ exitCode: 0, signal: null, stdout: JSON.stringify(state), stderr: '' });
    return createLxdDriver({ project: 'default', exec, canStart: () => true });
  }

  it('reports available counters and omits unavailable values', async () => {
    expect(
      await driver({
        status: 'Running',
        cpu: { usage: 120 },
        memory: { usage: 0, swap_usage: -1 },
        disk: { root: { usage: 512 }, other: { usage: 0 } },
      }).samples('ctr-1'),
    ).toEqual({ cpuNanoseconds: 120n, diskBytes: { root: 512 } });
  });

  it('omits ambiguous zero CPU, swap, memory and disk in a live state', async () => {
    expect(
      await driver({
        status: 'Running',
        status_code: 103,
        cpu: { usage: 0 },
        memory: { usage: 0, swap_usage: 0 },
        disk: { root: { usage: 0 } },
      }).samples('ctr-1'),
    ).toEqual({});
  });

  it('omits ambiguous zeroes and preserves positive disk observations', async () => {
    expect(
      await driver({ cpu: { usage: 0 }, disk: { root: { usage: 0 }, data: { usage: 2 } } }).samples(
        'ctr-1',
      ),
    ).toEqual({ diskBytes: { data: 2 } });
  });

  it('omits frozen zeroes and sentinel values', async () => {
    expect(
      await driver({
        status_code: 110,
        cpu: { usage: 0 },
        memory: { usage: -1, swap_usage: 0 },
        disk: { root: { usage: 0 } },
      }).samples('ctr-1'),
    ).toEqual({});
  });

  it('reports positive memory and swap counters', async () => {
    expect(
      await driver({
        status: 'Running',
        status_code: 103,
        memory: { usage: 4, swap_usage: 2 },
      }).samples('ctr-1'),
    ).toEqual({ memoryBytes: 4, swapBytes: 2 });
  });

  it.each([
    { status: 42 },
    { status_code: '103' },
    { status: 'Running', status_code: 102 },
    { status: 'Stopped', status_code: 103 },
  ])('rejects invalid or conflicting state fields', async (state) => {
    await expect(driver(state).samples('ctr-1')).rejects.toThrow();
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

  it.each([{ memory: { usage: '1' } }, { disk: [] }])(
    'rejects malformed counters',
    async (state) => {
      await expect(driver(state).samples('ctr-1')).rejects.toThrow();
    },
  );
});
