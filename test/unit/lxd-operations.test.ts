import { describe, expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { Exec } from '../../src/exec.js';

describe('pending LXD operations', () => {
  function driver(output: unknown) {
    const exec: Exec = () =>
      Promise.resolve({ exitCode: 0, signal: null, stdout: JSON.stringify(output), stderr: '' });
    return createLxdDriver({ exec, canStart: () => true });
  }

  it.each([
    [{ status_code: 103, metadata: { entity_url: '/1.0/instances/ctr-1' } }, true],
    [{ status_code: 103, metadata: { original_entity_url: '/1.0/containers/ctr-1' } }, true],
    [{ status_code: 103, resources: { instances: ['/1.0/instances/ctr-1'] } }, true],
    [{ status_code: 103, resources: { instances: ['/1.0/instances/ctr-1-extra'] } }, false],
    [{ status_code: 200, metadata: { entity_url: '/1.0/instances/ctr-1' } }, false],
  ])('matches exact resource paths', async (operation, expected) => {
    expect(await driver([operation]).pendingOperations('ctr-1')).toBe(expected);
  });

  it.each([{}, [{ status_code: '103' }], [{ status_code: 103, resources: { instances: 1 } }]])(
    'rejects malformed observations',
    async (output) => {
      await expect(driver(output).pendingOperations('ctr-1')).rejects.toThrow();
    },
  );
});
