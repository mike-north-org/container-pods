/** Gate preseed on a fresh pristine observation and verify requested state after dispatch. */
import type { Exec } from '../exec.js';
import { BootstrapDeadlineBeforeDispatch } from './bootstrap-deadline.js';
import {
  isCompleteBootstrapObservation,
  matchesBootstrapPreseed,
  type BootstrapObservation,
} from './bootstrap-observation.js';
import type { BootstrapOutcome, BootstrapReason } from './bootstrap-outcome.js';
import type { BootstrapPreseed } from './bootstrap-preseed.js';
import { isPristineObservation, pristineDifferences } from './bootstrap-pristine.js';

/** Independent requested-state and full pristine observations from one ready daemon. */
export interface InitializationObservation {
  readonly requested: BootstrapObservation;
  readonly pristine: unknown;
  readonly identity: { readonly fingerprint: string; readonly pid: number };
}

/** Compare and initialize only inside the lock and the caller's writer exclusion. */
export async function ensureBootstrapInitialized(
  exec: Exec,
  wanted: BootstrapPreseed,
  trustedBaseline: unknown,
  read: () => Promise<InitializationObservation>,
  signal?: AbortSignal,
): Promise<BootstrapOutcome> {
  let dispatched = false;
  let acknowledged = false;
  const failed = (reason: BootstrapReason): BootstrapOutcome => ({
    step: 'initialize',
    status: dispatched ? 'unverified' : 'failed',
    reason,
    mayHaveChanged: dispatched,
  });
  const evidence = (): { kind: 'initialization'; verifiedResources: string[] } => ({
    kind: 'initialization',
    verifiedResources: [
      ...wanted.storagePools.map((item) => `storage-pool:${item.name}`),
      ...wanted.networks.map((item) => `network:${item.name}`),
      ...wanted.profiles.map((item) => `profile:${item.name}`),
      ...wanted.projects.map((item) => `project:${item.name}`),
      ...Object.keys(wanted.config).map((key) => `config:${key}`),
    ],
  });
  try {
    if (signal?.aborted) return failed('aborted');
    const before = await read();
    if (signal?.aborted) return failed('aborted');
    if (
      !before.identity.fingerprint ||
      !Number.isSafeInteger(before.identity.pid) ||
      before.identity.pid <= 0
    )
      return failed('read-failed');
    if (!isCompleteBootstrapObservation(before.requested)) return failed('read-failed');
    const baseline: unknown =
      typeof trustedBaseline === 'function'
        ? (trustedBaseline as (observation: unknown) => unknown)(before.pristine)
        : trustedBaseline;
    if (baseline === undefined) return failed('unsupported-daemon');
    if (matchesBootstrapPreseed(wanted, before.requested))
      return { step: 'initialize', status: 'already-satisfied', evidence: evidence() };
    // An unmanaged host interface is not database state, but its name cannot
    // safely be used for a new managed network.
    const networkNames = new Set(wanted.networks.map((network) => network.name));
    const occupiedNetwork = (before.requested.networks as Record<string, unknown>[]).some(
      (network) => network.managed === false && networkNames.has(network.name as string),
    );
    if (occupiedNetwork || !isPristineObservation(before.pristine, baseline))
      return {
        step: 'initialize',
        status: 'conflict',
        reason: 'existing-state',
        mayHaveChanged: false,
        evidence: {
          kind: 'pristine-mismatch',
          differences: [
            ...pristineDifferences(before.pristine, baseline),
            ...(occupiedNetwork
              ? [
                  {
                    path: '/requested/networks',
                    observed: 'unmanaged name occupied',
                    expected: 'unoccupied name',
                  },
                ]
              : []),
          ],
        },
      };
    dispatched = true;
    const result = await exec({
      command: 'env',
      args: [
        '-u',
        'LXD_DIR',
        '-u',
        'LXD_SOCKET',
        '-u',
        'LXD_CONF',
        '/snap/bin/lxd',
        'init',
        '--preseed',
      ],
      stdin: wanted.bytes,
      signal,
    });
    if (result.exitCode !== 0 || result.signal !== null)
      return failed(signal?.aborted ? 'aborted' : 'write-failed');
    acknowledged = true;
    const after = await read();
    if (signal?.aborted) return failed('aborted');
    if (
      after.identity.fingerprint !== before.identity.fingerprint ||
      after.identity.pid !== before.identity.pid
    )
      return failed('read-failed');
    if (!isCompleteBootstrapObservation(after.requested)) return failed('read-failed');
    if (!matchesBootstrapPreseed(wanted, after.requested)) return failed('readback-mismatch');
    return { step: 'initialize', status: 'changed', evidence: evidence() };
  } catch (error) {
    if (error instanceof BootstrapDeadlineBeforeDispatch && !acknowledged) dispatched = false;
    return failed(
      signal?.aborted ? 'aborted' : dispatched && !acknowledged ? 'write-failed' : 'read-failed',
    );
  }
}
