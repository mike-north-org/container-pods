import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { FakeLxd } from '../support/fake-lxd.js';
import type { Exec } from '../../src/exec.js';

it('treats an ephemeral instance disappearing on forced stop as removed', async () => {
  const host = new FakeLxd();
  const driver = createLxdDriver({ exec: host.exec, project: 'default', canStart: () => true });
  await driver.launch('image-a', 'ctr-1');
  host.markEphemeral('ctr-1');
  await expect(driver.forceRemove('ctr-1')).resolves.toBeUndefined();
  expect(await driver.get('ctr-1')).toBeUndefined();
});

it('does not suppress not-found when no forced stop succeeded', async () => {
  const exec: Exec = (request) =>
    Promise.resolve(
      request.args?.includes('DELETE')
        ? { exitCode: 1, signal: null, stdout: '', stderr: 'not found' }
        : { exitCode: 0, signal: null, stdout: '{"status":"Stopped"}', stderr: '' },
    );
  const driver = createLxdDriver({ exec, project: 'default', canStart: () => true });
  await expect(driver.forceRemove('ctr-1')).rejects.toThrow(/not found/);
});

it('does not suppress unrelated deletion failures after a forced stop', async () => {
  const exec: Exec = (request) =>
    Promise.resolve(
      request.args?.includes('DELETE')
        ? { exitCode: 1, signal: null, stdout: '', stderr: 'permission denied' }
        : { exitCode: 0, signal: null, stdout: '{"status":"Running"}', stderr: '' },
    );
  const driver = createLxdDriver({ exec, project: 'default', canStart: () => true });
  await expect(driver.forceRemove('ctr-1')).rejects.toThrow(/permission denied/);
});

it('does not continue to deletion after a failed forced stop', async () => {
  let deleted = false;
  const exec: Exec = (request) => {
    if (request.args?.includes('DELETE')) deleted = true;
    return Promise.resolve(
      request.args?.includes('PUT')
        ? { exitCode: 1, signal: null, stdout: '', stderr: 'stop failed' }
        : { exitCode: 0, signal: null, stdout: '{"status":"Running"}', stderr: '' },
    );
  };
  const driver = createLxdDriver({ exec, project: 'default', canStart: () => true });
  await expect(driver.forceRemove('ctr-1')).rejects.toThrow(/stop failed/);
  expect(deleted).toBe(false);
});
