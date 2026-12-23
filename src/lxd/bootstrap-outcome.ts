/** Result vocabulary for independently observable steps of local LXD bootstrap. */

/** Ordered stages of host setup and access verification. */
export type BootstrapStep =
  'snapd' | 'install' | 'ready' | 'initialize' | 'membership' | 'verify-access';

/** Safe read-back establishing the state observed for a successful stage. */
export type BootstrapEvidence =
  | { readonly kind: 'snapd'; readonly version: string }
  | { readonly kind: 'snap'; readonly channel: string; readonly revision: string }
  | { readonly kind: 'daemon'; readonly version: string }
  | { readonly kind: 'initialization'; readonly verifiedResources: readonly string[] }
  | { readonly kind: 'membership'; readonly account: string; readonly group: string }
  | { readonly kind: 'access'; readonly account: string; readonly group: string };

/** A JSON pointer and the types present on each side of a pristine comparison.
 * Values are withheld; equal types at a listed path mean their values differ.
 */
export interface BootstrapPristineDifference {
  readonly path: string;
  readonly observed: string;
  readonly expected: string;
}

/** Why a requested stage could not be confirmed. */
export type BootstrapReason =
  | 'wrong-channel'
  | 'unsupported-host'
  | 'unsupported-daemon'
  | 'existing-state'
  | 'read-failed'
  | 'write-failed'
  | 'readback-mismatch'
  | 'wrong-account'
  | 'stale-session'
  | 'wrong-group'
  | 'permission-denied'
  | 'timed-out'
  | 'aborted';

/** One stage's observation, including uncertainty after a dispatched write. */
export type BootstrapOutcome =
  | {
      readonly step: BootstrapStep;
      readonly status: 'changed' | 'already-satisfied';
      readonly evidence: BootstrapEvidence;
    }
  | {
      readonly step: BootstrapStep;
      readonly status: 'conflict' | 'failed' | 'unverified';
      readonly reason: BootstrapReason;
      readonly mayHaveChanged: boolean;
      /** Present for initialization conflicts; values are represented by shape only. */
      readonly evidence?: {
        readonly kind: 'pristine-mismatch';
        readonly differences: readonly BootstrapPristineDifference[];
      };
    }
  | {
      readonly step: BootstrapStep;
      readonly status: 'skipped';
      readonly reason: 'blocked' | 'not-requested' | 'fresh-session-required';
    };

/** Fill the unattempted suffix after a stage stops, without implying a write. */
export function finishBootstrapOutcomes(
  attempted: readonly BootstrapOutcome[],
  membershipRequested: boolean,
): readonly BootstrapOutcome[] {
  const steps: readonly BootstrapStep[] = [
    'snapd',
    'install',
    'ready',
    'initialize',
    'membership',
    'verify-access',
  ];
  if (
    attempted.length === 0 ||
    attempted.length > steps.length ||
    attempted.some((item, index) => item.step !== steps[index])
  )
    throw new TypeError('Invalid bootstrap outcome sequence');
  const last = attempted.at(-1);
  if (last === undefined || !['failed', 'conflict', 'unverified'].includes(last.status))
    throw new TypeError('Bootstrap did not stop on a failure');
  return [
    ...attempted,
    ...steps.slice(attempted.length).map((step): BootstrapOutcome => ({
      step,
      status: 'skipped',
      reason:
        !membershipRequested && (step === 'membership' || step === 'verify-access')
          ? 'not-requested'
          : 'blocked',
    })),
  ];
}
