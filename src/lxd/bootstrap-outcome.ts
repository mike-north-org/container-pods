/** Result vocabulary for independently observable steps of local LXD bootstrap. */

/** Ordered stages of host setup and access verification. @public */
export type BootstrapStep =
  'snapd' | 'install' | 'ready' | 'initialize' | 'membership' | 'verify-access';

/** Safe read-back establishing the state observed for a successful stage. @public */
export type BootstrapEvidence =
  | {
      /** Evidence from the snap daemon. */
      readonly kind: 'snapd';
      /** Observed snapd version. */
      readonly version: string;
    }
  | {
      /** Evidence from the installed package. */
      readonly kind: 'snap';
      /** Observed tracking channel. */ readonly channel: string;
      /** Observed snap revision. */ readonly revision: string;
    }
  | {
      /** Evidence from the LXD daemon. */
      readonly kind: 'daemon';
      /** Observed daemon version. */
      readonly version: string;
    }
  | {
      /** Evidence from initialized resources. */
      readonly kind: 'initialization';
      /** Resources verified after initialization. */ readonly verifiedResources: readonly string[];
    }
  | {
      /** Evidence from the account's group membership. */
      readonly kind: 'membership';
      /** Account checked for membership. */ readonly account: string;
      /** Group checked for membership. */ readonly group: string;
    }
  | {
      /** Evidence from an access check. */
      readonly kind: 'access';
      /** Account used for access verification. */ readonly account: string;
      /** Group governing access. */ readonly group: string;
    };

/** A JSON pointer and the types present on each side of a pristine comparison.
 * Values are withheld; equal types at a listed path mean their values differ.
 * @public
 */
export interface BootstrapPristineDifference {
  /** JSON pointer identifying the differing value. */
  readonly path: string;
  /** Type observed at the path. */
  readonly observed: string;
  /** Type expected at the path. */
  readonly expected: string;
}

/** Why a requested stage could not be confirmed. @public */
export type BootstrapReason =
  | 'lock-busy'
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

/** One stage's observation, including uncertainty after a dispatched write. @public */
export type BootstrapOutcome =
  | {
      /** Stage to which the evidence belongs. */
      readonly step: BootstrapStep;
      /** Whether the stage changed state or was already satisfied. */
      readonly status: 'changed' | 'already-satisfied';
      /** Read-back supporting the successful outcome. */
      readonly evidence: BootstrapEvidence;
    }
  | {
      /** Stage whose result could not be confirmed. */
      readonly step: BootstrapStep;
      /** Nature of the unsuccessful observation. */
      readonly status: 'conflict' | 'failed' | 'unverified';
      /** Reason the stage could not be confirmed. */
      readonly reason: BootstrapReason;
      /** Whether a dispatched operation may have changed host state. */
      readonly mayHaveChanged: boolean;
      /** Present for initialization conflicts; values are represented by shape only. */
      readonly evidence?: {
        /** Identifies a mismatch with the expected pristine state. */
        readonly kind: 'pristine-mismatch';
        /** Redacted paths and types that differed. */
        readonly differences: readonly BootstrapPristineDifference[];
      };
    }
  | {
      /** Stage that was not attempted. */
      readonly step: BootstrapStep;
      /** Identifies an unattempted stage. */
      readonly status: 'skipped';
      /** Why the stage was not attempted. */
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
