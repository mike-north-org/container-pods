/** Execute ordered bootstrap stages within an already-held host lock. */
import type { Exec } from '../exec.js';
import type { AccessIdentity } from './bootstrap-access.js';
import { readBootstrapApi } from './bootstrap-api.js';
import {
  ensureBootstrapInitialized,
  type InitializationObservation,
} from './bootstrap-initialize.js';
import { ensureBootstrapInstall } from './bootstrap-install.js';
import { ensureBootstrapMembership } from './bootstrap-membership.js';
import type { ValidatedBootstrapOptions } from './bootstrap-options.js';
import { finishBootstrapOutcomes, type BootstrapOutcome } from './bootstrap-outcome.js';
import { ensureBootstrapReady } from './bootstrap-ready.js';
import { ensureBootstrapSnapd } from './bootstrap-snapd.js';

/** Stages that can safely support their dependents have confirmed observations. */
function succeeded(outcome: BootstrapOutcome): boolean {
  return outcome.status === 'changed' || outcome.status === 'already-satisfied';
}

/** Host results and, when needed, the identity for a caller-owned fresh session. */
export interface BootstrapHostResult {
  readonly outcomes: readonly BootstrapOutcome[];
  readonly accessIdentity?: Omit<AccessIdentity, 'signal'>;
}

/** Host-side choices exclude executors owned by the caller. */
export type BootstrapHostOptions = Omit<ValidatedBootstrapOptions, 'rootExec' | 'accessExec'> & {
  readonly accessRequested: boolean;
};

/** Caller must hold the host lock and exclude external daemon writers throughout this run. */
export async function runBootstrapHost(
  exec: Exec,
  options: BootstrapHostOptions,
  baseline: unknown,
  read: () => Promise<InitializationObservation>,
): Promise<BootstrapHostResult> {
  const attempted: BootstrapOutcome[] = [];
  const membershipRequested = options.membership !== undefined;
  const snapd = await ensureBootstrapSnapd(exec, options.snapd, options.signal);
  attempted.push(snapd);
  if (!succeeded(snapd))
    return { outcomes: finishBootstrapOutcomes(attempted, membershipRequested) };
  const install = await ensureBootstrapInstall(exec, options.channel, options.signal);
  attempted.push(install);
  if (!succeeded(install))
    return { outcomes: finishBootstrapOutcomes(attempted, membershipRequested) };
  const ready = await ensureBootstrapReady(exec, options.readyTimeoutSeconds, options.signal);
  attempted.push(ready);
  if (!succeeded(ready))
    return { outcomes: finishBootstrapOutcomes(attempted, membershipRequested) };
  const initialized = await ensureBootstrapInitialized(
    exec,
    options.preseed,
    baseline,
    read,
    options.signal,
  );
  attempted.push(initialized);
  if (!succeeded(initialized))
    return { outcomes: finishBootstrapOutcomes(attempted, membershipRequested) };
  if (!options.membership)
    return {
      outcomes: [
        ...attempted,
        { step: 'membership', status: 'skipped', reason: 'not-requested' },
        { step: 'verify-access', status: 'skipped', reason: 'not-requested' },
      ],
    };
  const membership = await ensureBootstrapMembership(exec, options.membership, options.signal);
  attempted.push(membership.outcome);
  if (!succeeded(membership.outcome)) return { outcomes: finishBootstrapOutcomes(attempted, true) };
  if (!options.accessRequested)
    return {
      outcomes: [
        ...attempted,
        { step: 'verify-access', status: 'skipped', reason: 'fresh-session-required' },
      ],
    };
  if (!membership.identity || !('evidence' in ready) || ready.evidence.kind !== 'daemon')
    throw new Error('Missing confirmed identity');
  let daemonFingerprint: string;
  let daemonPid: number;
  try {
    const metadata = await readBootstrapApi(exec, '/1.0', options.signal);
    if (
      typeof metadata !== 'object' ||
      metadata === null ||
      !('environment' in metadata) ||
      typeof metadata.environment !== 'object' ||
      metadata.environment === null ||
      !('certificate_fingerprint' in metadata.environment) ||
      typeof metadata.environment.certificate_fingerprint !== 'string' ||
      !metadata.environment.certificate_fingerprint ||
      !('server_pid' in metadata.environment) ||
      !Number.isSafeInteger(metadata.environment.server_pid) ||
      Number(metadata.environment.server_pid) <= 0
    )
      throw new Error('Invalid daemon identity');
    daemonFingerprint = metadata.environment.certificate_fingerprint;
    daemonPid = Number(metadata.environment.server_pid);
  } catch {
    return {
      outcomes: [
        ...attempted,
        {
          step: 'verify-access',
          status: 'failed',
          reason: options.signal?.aborted ? 'aborted' : 'read-failed',
          mayHaveChanged: false,
        },
      ],
    };
  }
  const accessIdentity = {
    ...membership.identity,
    daemonVersion: ready.evidence.version,
    daemonFingerprint,
    daemonPid,
  };
  return { outcomes: attempted, accessIdentity };
}
