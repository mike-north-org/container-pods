/** Classify public mutation failures from evidence owned by one invocation. */
import { MutationError, type MutationOutcome } from './mutation-error.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isLibraryError as isOwned } from './error-ownership.js';
export { markLibraryError } from './error-ownership.js';

/** Associate nested write requests with their public invocation. */
const activeBoundary = new AsyncLocalStorage<InvocationBoundary>();

/** Operations registered at a public mutation boundary. */
export const mutationBoundaryRegistry = new Set<string>();

/** Evidence available to a mutation while its public invocation is active. */
export interface InvocationBoundary {
  /** Record a mutating dispatch immediately before invoking its executor. */
  dispatch<T>(execute: () => Promise<T>): Promise<T>;
  /** Record a structured pre-effect refusal of the most recent request. */
  refusal(cause: unknown): unknown;
  /** Retain the provenance of an executor rejection. */
  reject(error: unknown): void;
  /** Resolve a structured result using the same evidence as a thrown failure. */
  finalize(error: unknown): { outcome: MutationOutcome; cause: unknown };
}

/** Record dispatch at a nested write boundary when a public mutation is active. */
export function dispatchMutation<T>(execute: () => Promise<T>): Promise<T> {
  const boundary = activeBoundary.getStore();
  return boundary ? boundary.dispatch(execute) : execute();
}

/** Retain a refusal receipt only within the invocation that received it. */
export function structuredRefusal(cause: unknown): unknown {
  return activeBoundary.getStore()?.refusal(cause) ?? cause;
}

/** Resolve a caught failure for an operation that reports structured results. */
export function finalizeMutationFailure(error: unknown): {
  outcome: MutationOutcome;
  cause: unknown;
} {
  return activeBoundary.getStore()?.finalize(error) ?? { outcome: 'not-applied', cause: error };
}

/** Record caller-owned failures from observation requests. */
export async function observeExecutor<T>(execute: () => Promise<T>): Promise<T> {
  try {
    return await execute();
  } catch (error) {
    activeBoundary.getStore()?.reject(error);
    throw error;
  }
}

/** Retain caller ownership when evaluating user-provided getters. */
export function observeInput<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    activeBoundary.getStore()?.reject(error);
    throw error;
  }
}

/** Unknown errors are caller-owned unless the caller identifies a library type. */
function noLibraryError(error: unknown): error is Error {
  return error instanceof Error && false;
}

/** Register a public method and classify each call independently. */
export function wrapMutation<A extends unknown[], T>(
  name: string,
  operation: (boundary: InvocationBoundary, ...args: A) => Promise<T>,
  isLibraryError: (error: unknown) => error is Error = noLibraryError,
): (...args: A) => Promise<T> {
  mutationBoundaryRegistry.add(name);
  return (...args) =>
    classifyInvocation(name, (boundary) => operation(boundary, ...args), isLibraryError);
}

/** Run one public mutation and classify a failure from this invocation's evidence. */
export async function classifyInvocation<T>(
  name: string,
  operation: (boundary: InvocationBoundary) => Promise<T>,
  isLibraryError: (error: unknown) => error is Error = noLibraryError,
): Promise<T> {
  mutationBoundaryRegistry.add(name);
  let dispatched = 0;
  const executorRejections: unknown[] = [];
  const refusals = new WeakMap<object, { cause: unknown; dispatch: number }>();
  const boundary: InvocationBoundary = {
    dispatch: async (execute) => {
      dispatched++;
      try {
        return await execute();
      } catch (error) {
        executorRejections.push(error);
        throw error;
      }
    },
    refusal: (cause) => {
      const evidence = {};
      refusals.set(evidence, { cause, dispatch: dispatched });
      return evidence;
    },
    reject: (error) => {
      executorRejections.push(error);
    },
    finalize: (error) => {
      const evidence =
        typeof error === 'object' && error !== null ? refusals.get(error) : undefined;
      return {
        cause: evidence ? evidence.cause : error,
        outcome:
          dispatched === 0
            ? 'not-applied'
            : evidence?.dispatch === 1 && dispatched === 1
              ? 'failed'
              : 'indeterminate',
      };
    },
  };
  try {
    return await activeBoundary.run(boundary, () => operation(boundary));
  } catch (caught) {
    const { cause, outcome } = boundary.finalize(caught);
    let annotated = false;
    try {
      if (
        !executorRejections.includes(cause) &&
        isOwned(cause) &&
        isLibraryError(cause) &&
        Object.isExtensible(cause) &&
        !('outcome' in cause)
      ) {
        Object.defineProperty(cause, 'outcome', { value: outcome, enumerable: false });
        annotated = (cause as Error & { outcome?: unknown }).outcome === outcome;
      }
    } catch {
      /* Opaque errors are retained as the wrapper's cause. */
    }
    if (annotated) throw cause;
    throw new MutationError(outcome, 'Mutation failed', { cause });
  }
}
