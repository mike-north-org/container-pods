/** Wait for a live LXD fixture's systemd startup before using boot-sensitive paths. */
import { setTimeout as sleep } from 'node:timers/promises';
import type { Exec } from '../../src/exec.js';

/** Accept degraded startup too: systemd has finished its startup jobs in either state. */
export async function waitForGuestBoot(
  exec: Exec,
  name: string,
  deadlineMs = 120_000,
  intervalMs = 1000,
): Promise<void> {
  const signal = AbortSignal.timeout(deadlineMs);
  let observation = 'no response';
  try {
    while (!signal.aborted) {
      const result = await exec({
        command: 'lxc',
        args: ['exec', name, '--', 'systemctl', 'is-system-running'],
        signal,
        killSignal: 'SIGKILL',
      });
      observation = `stdout: ${result.stdout.trim()}; stderr: ${result.stderr.trim()}`;
      if (/^(running|degraded)$/.test(result.stdout.trim())) return;
      await sleep(intervalMs, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  throw new Error(`Guest boot timed out after ${String(deadlineMs)}ms: ${observation}`);
}
