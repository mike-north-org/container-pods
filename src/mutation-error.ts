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

/** A library diagnostic; provider output may contain submitted configuration and must be handled accordingly. */
export interface ProviderDiagnosticError extends Error {
  /** Untrusted provider output, which may contain any data the provider received. */
  readonly providerDiagnostic: unknown;
}

/** Keep untrusted provider output separate from the fixed error message. */
export function providerError(
  message: string,
  providerDiagnostic: unknown,
): ProviderDiagnosticError {
  return withProviderDiagnostic(new Error(message), providerDiagnostic);
}

/** Attach untrusted provider evidence without changing an error's class. */
export function withProviderDiagnostic<T extends Error>(
  error: T,
  providerDiagnostic: unknown,
): T & ProviderDiagnosticError {
  return Object.assign(error, { providerDiagnostic });
}

/** Parse untrusted provider JSON without placing parser diagnostics in an error message. */
export function parseProviderJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw providerError('Invalid provider response', { text, error });
  }
}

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
    Object.defineProperty(this, 'outcome', {
      value: outcome,
      configurable: true,
      enumerable: false,
      writable: false,
    });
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

/** Return provider detail for structured outcomes without placing it in their wording. */
export function providerDiagnosticText(error: unknown): string {
  try {
    if (typeof error === 'object' && error !== null && 'providerDiagnostic' in error) {
      const detail = error.providerDiagnostic;
      if (typeof detail === 'object' && detail !== null && !(detail instanceof Error))
        return JSON.stringify(detail);
      return failureMessage(detail);
    }
  } catch {
    /* Uninspectable values are represented by the safe fallback. */
  }
  return failureMessage(error);
}

/** Classify extensible errors in place. Non-errors and errors that cannot accept the outcome are wrapped with the original as cause. Conflicting classifications from separate invocations fall back to indeterminate. */
export function mutationFailure(
  outcome: MutationOutcome,
  cause: unknown,
): Error & { readonly outcome: MutationOutcome } {
  let isError = false;
  try {
    isError = cause instanceof Error;
  } catch {
    /* Uninspectable values remain causes. */
  }
  if (isError) {
    try {
      const error = cause as Error;
      const descriptor = Object.getOwnPropertyDescriptor(error, 'outcome');
      if (Object.isExtensible(error) && (!descriptor || descriptor.configurable))
        return markProviderFailure(error, outcome);
    } catch {
      /* An inaccessible error remains the original cause. */
    }
  }
  return markProviderFailure(new MutationError(outcome, 'Mutation failed', { cause }), outcome);
}

/** Attach evidence to a locally constructed provider error without changing its identity. */
export function markProviderFailure<T extends Error>(
  error: T,
  outcome: MutationOutcome,
): T & { readonly outcome: MutationOutcome } {
  const previous = Object.getOwnPropertyDescriptor(error, 'outcome')?.value as unknown;
  const origin = origins.get(error);
  if (origin !== undefined && origin !== invocation.getStore() && previous !== outcome)
    outcome = 'indeterminate';
  Object.defineProperty(error, 'outcome', {
    value: outcome,
    configurable: true,
    enumerable: false,
    writable: false,
  });
  try {
    if ((error as T & { outcome?: unknown }).outcome !== outcome)
      return recordMutationFailure(
        new MutationError(outcome, 'Mutation failed', { cause: error }),
      ) as unknown as T & { readonly outcome: MutationOutcome };
  } catch {
    return recordMutationFailure(
      new MutationError(outcome, 'Mutation failed', { cause: error }),
    ) as unknown as T & { readonly outcome: MutationOutcome };
  }
  return recordMutationFailure(error as T & { readonly outcome: MutationOutcome });
}
