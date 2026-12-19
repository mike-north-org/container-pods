/**
 * Dispatch evidence: `not-applied` precedes the mutating executor call;
 * `failed` is a completed failure response; `indeterminate` leaves effects
 * uncertain, including a later failure after an earlier step succeeded.
 */
export type MutationOutcome = 'not-applied' | 'failed' | 'indeterminate';

/** A mutation failure with dispatch evidence and its original cause. Provider-specific errors may instead retain their own class; use {@link isMutationError} to recognize both. */
export class MutationError extends Error {
  constructor(
    /** What the library observed at the mutation boundary. */
    readonly outcome: MutationOutcome,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'MutationError';
  }
}

/** Identify classified errors, including preserved provider-specific error types. */
export function isMutationError(error: unknown): error is MutationError {
  return (
    error instanceof Error &&
    'outcome' in error &&
    (error.outcome === 'not-applied' ||
      error.outcome === 'failed' ||
      error.outcome === 'indeterminate')
  );
}

/** Preserve the original diagnostic when classifying a failure. */
export function mutationFailure(outcome: MutationOutcome, cause: unknown): MutationError {
  if (cause instanceof Error && !(cause instanceof DOMException) && !isMutationError(cause)) {
    const copy = Object.create(Object.getPrototypeOf(cause) as object | null) as MutationError;
    Object.defineProperties(copy, Object.getOwnPropertyDescriptors(cause));
    Object.defineProperty(copy, 'outcome', {
      value: outcome,
      enumerable: true,
      configurable: true,
    });
    if (!('cause' in copy))
      Object.defineProperty(copy, 'cause', { value: cause, configurable: true });
    return copy;
  }
  return new MutationError(outcome, cause instanceof Error ? cause.message : String(cause), {
    cause,
  });
}
