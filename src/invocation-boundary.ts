/** Classify public mutation failures from evidence owned by one invocation. */
import { MutationError, type MutationOutcome } from './mutation-error.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isLibraryError as isOwned, markLibraryError } from './error-ownership.js';
import { lxdDeadlineContext, LxdOperationDeadlineError } from './lxd/deadline.js';
export { markLibraryError } from './error-ownership.js';

/** Associate nested write requests with their public invocation. */
const activeBoundary = new AsyncLocalStorage<InvocationBoundary>();

/** Whether a public mutation currently owns this asynchronous request. */
export function mutationInProgress(): boolean {
  return activeBoundary.getStore() !== undefined;
}

/** Check rejection provenance without inspecting the rejected value. */
export function isExecutorRejection(error: unknown): boolean {
  return activeBoundary.getStore()?.rejected(error) ?? false;
}

/** Operations registered at a public mutation boundary. */
export const mutationBoundaryRegistry = new Set<string>();

/** Evidence available to a mutation while its public invocation is active. */
export interface InvocationBoundary {
  /** Associate an expiry with this invocation for final classification. */
  deadline(error: LxdOperationDeadlineError): LxdOperationDeadlineError;
  /** Record a mutating dispatch immediately before invoking its executor. */
  dispatch<T>(execute: () => Promise<T>): Promise<T>;
  /** Record a structured pre-effect refusal of the most recent request. */
  refusal(cause: unknown): unknown;
  /** Record a node-confirmed refusal before the dispatched mutation took effect. */
  preEffectRefusal(cause: unknown): unknown;
  /** Retain the provenance of an executor rejection. */
  reject(error: unknown): void;
  /** Whether this invocation observed this exact executor rejection. */
  rejected(error: unknown): boolean;
  /** Resolve a structured result using the same evidence as a thrown failure. */
  finalize(error: unknown, checkpoint?: number): { outcome: MutationOutcome; cause: unknown };
  /** Capture the current dispatch position for a separately reported resource. */
  checkpoint(): number;
}

/** Record dispatch at a nested write boundary when a public mutation is active. */
export function dispatchMutation<T>(execute: () => Promise<T>): Promise<T> {
  const expired = lxdDeadlineContext.getStore()?.expired;
  if (expired) return Promise.reject(expired);
  const boundary = activeBoundary.getStore();
  return boundary ? boundary.dispatch(execute) : execute();
}

/** Retain a refusal receipt only within the invocation that received it. */
export function structuredRefusal(cause: unknown): unknown {
  return activeBoundary.getStore()?.refusal(cause) ?? cause;
}

/** Retain a node-confirmed pre-effect refusal within its owning invocation. */
export function preEffectRefusal(cause: unknown): unknown {
  return activeBoundary.getStore()?.preEffectRefusal(cause) ?? cause;
}

/** Resolve a caught failure for an operation that reports structured results. */
export function finalizeMutationFailure(
  error: unknown,
  checkpoint = 0,
): {
  outcome: MutationOutcome;
  cause: unknown;
} {
  return (
    activeBoundary.getStore()?.finalize(error, checkpoint) ?? {
      outcome: 'not-applied',
      cause: error,
    }
  );
}

/** Capture the dispatch position before an independently reported resource. */
export function mutationCheckpoint(): number {
  return activeBoundary.getStore()?.checkpoint() ?? 0;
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
  const refusedDispatches = new Set<number>();
  let ownDeadline: LxdOperationDeadlineError | undefined;
  const executorRejections: unknown[] = [];
  const refusals = new WeakMap<object, { cause: unknown; dispatch: number; preEffect: boolean }>();
  const boundary: InvocationBoundary = {
    deadline: (error) => (ownDeadline = error),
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
      refusedDispatches.add(dispatched);
      const evidence = {};
      refusals.set(evidence, { cause, dispatch: dispatched, preEffect: false });
      return evidence;
    },
    preEffectRefusal: (cause) => {
      refusedDispatches.add(dispatched);
      const evidence = {};
      refusals.set(evidence, { cause, dispatch: dispatched, preEffect: true });
      return evidence;
    },
    reject: (error) => {
      executorRejections.push(error);
    },
    rejected: (error) => executorRejections.some((value) => Object.is(value, error)),
    checkpoint: () => dispatched,
    finalize: (error, checkpoint = 0) => {
      const evidence =
        typeof error === 'object' && error !== null ? refusals.get(error) : undefined;
      return {
        cause: evidence ? evidence.cause : error,
        outcome:
          dispatched === checkpoint
            ? 'not-applied'
            : evidence?.dispatch === checkpoint + 1 && dispatched === checkpoint + 1
              ? evidence.preEffect
                ? 'not-applied'
                : 'failed'
              : 'indeterminate',
      };
    },
  };
  try {
    return await activeBoundary.run(boundary, () => operation(boundary));
  } catch (caught) {
    const finalized = boundary.finalize(caught);
    const cause = finalized.cause;
    const outcome =
      cause === ownDeadline && refusedDispatches.size === dispatched
        ? 'not-applied'
        : finalized.outcome;
    if (cause === ownDeadline && ownDeadline) {
      throw markLibraryError(
        new LxdOperationDeadlineError(
          name.replace(/^lxd\./, ''),
          outcome === 'not-applied' ? 'not-applied' : 'indeterminate',
          ownDeadline.partial,
        ),
      );
    }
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
