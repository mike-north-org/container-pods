import { markLibraryError } from './error-ownership.js';
const providerErrors = new WeakSet<Error>();

/**
 * Dispatch evidence: `not-applied` precedes the mutating executor call;
 * `failed` is a structured refusal before any effect; `indeterminate` leaves effects
 * uncertain, including a later failure after an earlier step succeeded.
 * @public
 */
export type MutationOutcome = 'not-applied' | 'failed' | 'indeterminate';

/** A library diagnostic; provider output may contain submitted configuration and must be handled accordingly. @public */
export interface ProviderDiagnosticError extends Error {
  /** Untrusted provider output, which may contain any data the provider received. */
  readonly providerDiagnostic: unknown;
}

/** Keep untrusted provider output separate from the fixed error message. */
export function providerError(
  message: string,
  providerDiagnostic: unknown,
): ProviderDiagnosticError {
  const error = withProviderDiagnostic(new Error(message), providerDiagnostic);
  return error;
}

/** Recognize errors constructed locally to hold untrusted provider diagnostics. */
export function isProviderError(error: unknown): error is ProviderDiagnosticError {
  return error instanceof Error && providerErrors.has(error);
}

/** Attach untrusted provider evidence without changing an error's class. */
export function withProviderDiagnostic<T extends Error>(
  error: T,
  providerDiagnostic: unknown,
): T & ProviderDiagnosticError {
  providerErrors.add(error);
  markLibraryError(error);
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

/** A mutation failure with dispatch evidence and its original cause. Provider-specific errors may instead retain their own class; use {@link isMutationError} to recognize both. @public */
export class MutationError extends Error {
  /** Preserve dispatch evidence and the underlying failure. */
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

/** Identify classified errors, including preserved provider-specific error types. @public */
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
      if (detail === undefined) return failureMessage(error);
      if (typeof detail === 'object' && detail !== null && !(detail instanceof Error))
        return JSON.stringify(detail);
      return failureMessage(detail);
    }
  } catch {
    /* Uninspectable values are represented by the safe fallback. */
  }
  return failureMessage(error);
}
