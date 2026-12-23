import { AsyncLocalStorage } from 'node:async_hooks';

/** Associate internal classifications with the public invocation that established them. */
const invocation = new AsyncLocalStorage<object>();
const origins = new WeakMap<object, object>();

/** Establish a separate classification scope for a public mutation. */
export function withMutationContext<T>(operation: () => T): T {
  return invocation.run({}, operation);
}

/** Mark evidence created by this invocation. */
export function recordMutationFailure<T extends Error>(error: T): T {
  const current = invocation.getStore();
  if (current) origins.set(error, current);
  return error;
}

/** Test whether this invocation established the error's classification. */
export function isCurrentMutationFailure(
  error: unknown,
): error is Error & { readonly outcome: MutationOutcome } {
  const current = invocation.getStore();
  return (
    current !== undefined &&
    typeof error === 'object' &&
    error !== null &&
    origins.get(error) === current
  );
}

/**
 * Dispatch evidence: `not-applied` precedes the mutating executor call;
 * `failed` is a structured refusal before any effect; `indeterminate` leaves effects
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
  try {
    return (
      error instanceof Error &&
      'outcome' in error &&
      (error.outcome === 'not-applied' ||
        error.outcome === 'failed' ||
        error.outcome === 'indeterminate')
    );
  } catch {
    return false;
  }
}

/** Render untrusted failure values without allowing formatting to replace the failure. */
export function failureMessage(cause: unknown): string {
  try {
    const message: unknown = cause instanceof Error ? cause.message : String(cause);
    return typeof message === 'string' ? message : 'Unrenderable failure';
  } catch {
    return 'Unrenderable failure';
  }
}

/** Redact submitted values from a diagnostic, including their JSON-escaped form. */
export function redactFailure(cause: unknown, values: readonly string[]): Error {
  let message = failureMessage(cause);
  for (const value of values) {
    if (!value) continue;
    message = message.replaceAll(value, '[redacted]');
    const encoded = JSON.stringify(value).slice(1, -1);
    if (encoded !== value) message = message.replaceAll(encoded, '[redacted]');
  }
  return new Error(message);
}

/** Preserve the original diagnostic when classifying a failure. */
export function mutationFailure(outcome: MutationOutcome, cause: unknown): MutationError {
  return recordMutationFailure(new MutationError(outcome, failureMessage(cause), { cause }));
}

/** Attach evidence to a locally constructed provider error without changing its identity. */
export function markProviderFailure<T extends Error>(
  error: T,
  outcome: MutationOutcome,
): T & { readonly outcome: MutationOutcome } {
  Object.defineProperty(error, 'outcome', { value: outcome, configurable: true, enumerable: true });
  return recordMutationFailure(error as T & { readonly outcome: MutationOutcome });
}
