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
  let sleeping = false;
  /** The final observation has its own bound because the boot deadline has expired. */
  const probe = async (probeSignal: AbortSignal): Promise<boolean> => {
    const result = await exec({
      command: 'lxc',
      args: ['exec', name, '--', 'systemctl', 'is-system-running'],
      signal: probeSignal,
      killSignal: 'SIGKILL',
    });
    observation = `stdout: ${result.stdout.trim()}; stderr: ${result.stderr.trim()}`;
    return /^(running|degraded)$/.test(result.stdout.trim());
  };
  try {
    while (!signal.aborted) {
      if (await probe(signal)) return;
      sleeping = true;
      await sleep(intervalMs, undefined, { signal });
      sleeping = false;
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  if (sleeping) {
    const finalSignal = AbortSignal.timeout(1000);
    try {
      if (await probe(finalSignal)) return;
    } catch (error) {
      if (!finalSignal.aborted) throw error;
    }
  }
  throw new Error(`Guest boot timed out after ${String(deadlineMs)}ms: ${observation}`);
}
