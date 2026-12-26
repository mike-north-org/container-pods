/** Install the requested LXD snap only when inventory establishes absence. */
import type { Exec } from '../exec.js';
import { BootstrapDeadlineBeforeDispatch } from './bootstrap-deadline.js';
import type { BootstrapOutcome, BootstrapReason } from './bootstrap-outcome.js';
import { parseSnapdInventory, type InstalledLxdSnap } from './bootstrap-snap.js';

/** Observe and optionally install while the caller holds the host bootstrap lock. */
export async function ensureBootstrapInstall(
  exec: Exec,
  channel: string,
  signal?: AbortSignal,
): Promise<BootstrapOutcome> {
  let dispatched = false;
  let acknowledged = false;
  const failed = (reason: BootstrapReason): BootstrapOutcome => ({
    step: 'install',
    status: dispatched ? 'unverified' : 'failed',
    reason,
    mayHaveChanged: dispatched,
  });
  const inventory = async (): Promise<InstalledLxdSnap | undefined> => {
    const result = await exec({
      command: 'curl',
      args: [
        '--disable',
        '--silent',
        '--show-error',
        '--fail',
        '--noproxy',
        '*',
        '--max-time',
        '60',
        '--unix-socket',
        '/run/snapd.socket',
        'http://./v2/snaps',
      ],
      signal,
    });
    if (result.exitCode !== 0 || result.signal !== null) throw new Error('Snap inventory failed');
    return parseSnapdInventory(result.stdout);
  };
  try {
    if (signal?.aborted) return failed('aborted');
    let installed = await inventory();
    if (installed) {
      if (installed.channel !== channel)
        return {
          step: 'install',
          status: 'conflict',
          reason: 'wrong-channel',
          mayHaveChanged: false,
        };
      return {
        step: 'install',
        status: 'already-satisfied',
        evidence: { kind: 'snap', ...installed },
      };
    }
    if (signal?.aborted) return failed('aborted');
    dispatched = true;
    const result = await exec({
      command: 'snap',
      args: ['install', 'lxd', `--channel=${channel}`],
      signal,
    });
    if (result.exitCode !== 0 || result.signal !== null)
      return failed(signal?.aborted ? 'aborted' : 'write-failed');
    acknowledged = true;
    installed = await inventory();
    if (!installed || installed.channel !== channel) return failed('readback-mismatch');
    return { step: 'install', status: 'changed', evidence: { kind: 'snap', ...installed } };
  } catch (error) {
    if (error instanceof BootstrapDeadlineBeforeDispatch && !acknowledged) dispatched = false;
    return failed(
      signal?.aborted ? 'aborted' : dispatched && !acknowledged ? 'write-failed' : 'read-failed',
    );
  }
}
