/** Verify the live fixture waits for systemd, including an unavailable bus. */
import { expect, it, vi } from 'vitest';
import type { Exec } from '../../src/exec.js';
import { waitForGuestBoot } from '../support/guest-boot.js';

it.each(['running', 'degraded'])('waits through bus failures until %s', async (state) => {
  const exec = vi
    .fn<Exec>()
    .mockResolvedValueOnce({
      stdout: '',
      stderr: 'Failed to connect to bus',
      exitCode: 1,
      signal: null,
    })
    .mockResolvedValueOnce({ stdout: 'starting\n', stderr: '', exitCode: 1, signal: null })
    .mockResolvedValueOnce({
      stdout: `${state}\n`,
      stderr: '',
      exitCode: state === 'running' ? 0 : 1,
      signal: null,
    });
  await waitForGuestBoot(exec, 'guest', 1000, 1);
  expect(exec).toHaveBeenCalledTimes(3);
  expect(exec.mock.calls[0]?.[0].args).toEqual([
    'exec',
    'guest',
    '--',
    'systemctl',
    'is-system-running',
  ]);
});

it('reports the last observation when the deadline expires', async () => {
  const exec = vi.fn().mockResolvedValue({
    stdout: '',
    stderr: 'Failed to connect to bus',
    exitCode: 1,
    signal: null,
  });
  await expect(waitForGuestBoot(exec, 'guest', 30, 5)).rejects.toThrow(
    /Guest boot timed out.*Failed to connect to bus/s,
  );
});

it('checks readiness at the deadline after the last polling interval', async () => {
  const started = Date.now();
  const exec = vi.fn<Exec>().mockImplementation(() =>
    Promise.resolve({
      stdout: Date.now() - started >= 40 ? 'running\n' : 'starting\n',
      stderr: '',
      exitCode: 0,
      signal: null,
    }),
  );
  await expect(waitForGuestBoot(exec, 'guest', 50, 100)).resolves.toBeUndefined();
  expect(exec).toHaveBeenCalledTimes(2);
});

it('aborts an in-flight probe and reports the boot deadline', async () => {
  let aborted = false;
  const exec = vi.fn<Exec>().mockImplementation(
    (request) =>
      new Promise((_, reject) => {
        const bound = setTimeout(() => {
          reject(new Error('probe was not aborted'));
        }, 500);
        request.signal?.addEventListener('abort', () => {
          clearTimeout(bound);
          aborted = true;
          reject(new Error('probe aborted'));
        });
      }),
  );
  await expect(waitForGuestBoot(exec, 'guest', 30, 5)).rejects.toThrow(/Guest boot timed out/);
  expect(aborted).toBe(true);
});
