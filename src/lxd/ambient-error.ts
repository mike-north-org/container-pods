/** Refusals for guarantees the ambient CLI cannot provide in one invocation. */
import type { LxdDriver } from '../lxd-driver.js';

/** Public driver operations and the guest-update adapter can refuse ambient use. @public */
export type LxdAmbientOperation = Exclude<keyof LxdDriver, 'kind'> | 'updateGuest';

/** Stable reasons for refusing an ambient operation. @public */
export type LxdAmbientUnsupportedReason =
  | 'identity-required'
  | 'project-unsafe-query'
  | 'project-context-required'
  | 'conditional-write-required'
  | 'multi-command-required';

/** An ambient operation was refused before submitting an executor request. @public */
export class LxdAmbientUnsupportedError extends Error {
  /** Preserve the refused operation and its reason. */
  constructor(
    /** The public operation that could not be performed. */
    readonly operation: LxdAmbientOperation,
    /** The guarantee that requires refusing the operation. */
    readonly reason: LxdAmbientUnsupportedReason,
  ) {
    super(`LXD ambient operation ${operation} is unsupported: ${reason}`);
    this.name = 'LxdAmbientUnsupportedError';
  }
}
