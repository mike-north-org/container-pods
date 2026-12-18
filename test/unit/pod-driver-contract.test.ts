import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { PodDriver } from '../../src/pod-driver.js';
import type { Exec } from '../../src/exec.js';

it('implements the provider-neutral driver contract', () => {
  const exec: Exec = () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  const driver: PodDriver = createLxdDriver({ project: 'default', exec, canStart: () => true });
  expect(driver.kind).toBe('lxd');
});
