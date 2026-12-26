/** Dispatch a lock-held host worker and conservatively report lost responses. */
import { verifyBootstrapAccess } from './bootstrap-access.js';
import { bootstrapLockConflictExitCode, lockedBootstrapRequest } from './bootstrap-lock.js';
import type { ValidatedBootstrapOptions } from './bootstrap-options.js';
import { finishBootstrapOutcomes, type BootstrapOutcome } from './bootstrap-outcome.js';
import { decodeBootstrapHostResult, encodeBootstrapHostInput } from './bootstrap-wire.js';

/** Pause between nonblocking attempts, ending promptly on caller cancellation. */
function lockPause(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal?.addEventListener('abort', finish, { once: true });
    if (signal?.aborted) finish();
  });
}

/** A host transport loss leaves every dispatched mutation potentially effective. */
function unknownResult(options: ValidatedBootstrapOptions): readonly BootstrapOutcome[] {
  const reason = options.signal?.aborted ? 'aborted' : 'read-failed';
  return [
    { step: 'snapd', status: 'unverified', reason, mayHaveChanged: true },
    { step: 'install', status: 'unverified', reason, mayHaveChanged: true },
    { step: 'ready', status: 'unverified', reason, mayHaveChanged: false },
    { step: 'initialize', status: 'unverified', reason, mayHaveChanged: true },
    options.membership
      ? { step: 'membership', status: 'unverified', reason, mayHaveChanged: true }
      : { step: 'membership', status: 'skipped', reason: 'not-requested' },
    {
      step: 'verify-access',
      status: 'skipped',
      reason: options.membership ? 'blocked' : 'not-requested',
    },
  ];
}

/** The helper text is library-owned; caller values travel only on standard input. */
export async function dispatchBootstrapHost(
  options: ValidatedBootstrapOptions,
  helper: readonly string[],
): Promise<readonly BootstrapOutcome[]> {
  if (options.signal?.aborted)
    return finishBootstrapOutcomes(
      [{ step: 'snapd', status: 'failed', reason: 'aborted', mayHaveChanged: false }],
      options.membership !== undefined,
    );
  let result;
  try {
    const started = performance.now();
    let finalAttempt = false;
    for (;;) {
      result = await options.rootExec(
        lockedBootstrapRequest(
          helper,
          encodeBootstrapHostInput(options),
          options.signal,
          options.lockWaitSeconds,
        ),
      );
      if (
        options.lockWaitSeconds !== undefined &&
        result.exitCode === bootstrapLockConflictExitCode &&
        result.signal === null
      ) {
        if (options.signal?.aborted)
          return finishBootstrapOutcomes(
            [{ step: 'snapd', status: 'failed', reason: 'aborted', mayHaveChanged: false }],
            options.membership !== undefined,
          );
        const remaining = options.lockWaitSeconds * 1000 - (performance.now() - started);
        if (remaining <= 0 && !finalAttempt && options.lockWaitSeconds > 0) {
          finalAttempt = true;
          continue;
        }
        if (remaining <= 0)
          return finishBootstrapOutcomes(
            [{ step: 'snapd', status: 'failed', reason: 'lock-busy', mayHaveChanged: false }],
            options.membership !== undefined,
          );
        await lockPause(Math.min(100, remaining), options.signal);
        if (options.signal?.aborted)
          return finishBootstrapOutcomes(
            [{ step: 'snapd', status: 'failed', reason: 'aborted', mayHaveChanged: false }],
            options.membership !== undefined,
          );
        if (performance.now() - started >= options.lockWaitSeconds * 1000) finalAttempt = true;
        continue;
      }
      break;
    }
    if (result.exitCode !== 0 || result.signal !== null) return unknownResult(options);
    const report = decodeBootstrapHostResult(result.stdout);
    if (options.snapd.kind === 'require-present' && report.outcomes[0]?.status === 'changed')
      return unknownResult(options);
    if (report.outcomes[2]?.status === 'changed') return unknownResult(options);
    const install = report.outcomes[1];
    if (
      install &&
      'evidence' in install &&
      (install.evidence.kind !== 'snap' || install.evidence.channel !== options.channel)
    )
      return unknownResult(options);
    const initialization = report.outcomes[3];
    // Conflict evidence describes a refusal; only successful evidence claims
    // that the caller's requested resources were verified.
    if (initialization?.status === 'changed' || initialization?.status === 'already-satisfied') {
      if (initialization.evidence.kind !== 'initialization') return unknownResult(options);
      const verifiedResources = initialization.evidence.verifiedResources;
      const expected = [
        ...options.preseed.storagePools.map((item) => `storage-pool:${item.name}`),
        ...options.preseed.networks.map((item) => `network:${item.name}`),
        ...options.preseed.profiles.map((item) => `profile:${item.name}`),
        ...options.preseed.projects.map((item) => `project:${item.name}`),
        ...Object.keys(options.preseed.config).map((key) => `config:${key}`),
      ];
      if (
        expected.length !== verifiedResources.length ||
        expected.some((key) => !verifiedResources.includes(key))
      )
        return unknownResult(options);
    }
    const membership = report.outcomes[4];
    if (
      membership?.status === 'skipped' &&
      membership.reason === 'not-requested' &&
      options.membership
    )
      return unknownResult(options);
    const access = report.outcomes[5];
    if (access?.status === 'already-satisfied' || access?.status === 'changed')
      return unknownResult(options);
    if (
      access?.status === 'skipped' &&
      access.reason === 'fresh-session-required' &&
      options.accessExec
    )
      return unknownResult(options);
    if (
      membership &&
      'evidence' in membership &&
      (membership.evidence.kind !== 'membership' ||
        !options.membership ||
        membership.evidence.account !== options.membership.account ||
        membership.evidence.group !== options.membership.group)
    )
      return unknownResult(options);
    if (!report.accessIdentity) return report.outcomes;
    if (
      !options.accessExec ||
      !options.membership ||
      report.accessIdentity.account !== options.membership.account ||
      report.accessIdentity.group !== options.membership.group
    )
      return unknownResult(options);
    const outcome = await verifyBootstrapAccess(options.accessExec, {
      ...report.accessIdentity,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return [...report.outcomes, outcome];
  } catch {
    return unknownResult(options);
  }
}
