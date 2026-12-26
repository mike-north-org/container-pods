/** Bound local observation without cancelling the daemon's accepted operation. */
import { markLibraryError } from '../error-ownership.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { PrepareOutcome } from './prepare.js';
import type { ApplyResult } from '../settings.js';

/** One call retains its first expired step across nested error handling. */
export const lxdDeadlineContext = new AsyncLocalStorage<{
  expired?: LxdOperationDeadlineError;
  partial?: readonly PrepareOutcome[] | ApplyResult;
  expiredPartial?: readonly PrepareOutcome[] | ApplyResult;
}>();

/** A bounded LXD call expired; no further daemon steps are dispatched by that call. @public */
export class LxdOperationDeadlineError extends Error {
  /** Dispatch evidence: not-applied before any mutation, otherwise indeterminate. */
  /** Create an expiry for the named operation and its partial results. */
  constructor(
    operation: string,
    /** Dispatch evidence for the expired call. */
    readonly outcome: 'not-applied' | 'indeterminate',
    /** Preparation outcomes or settings established before expiry, when available. */
    readonly partial?: readonly PrepareOutcome[] | ApplyResult,
  ) {
    super(`LXD ${operation} observation timed out`);
    Object.defineProperties(this, {
      outcome: { value: outcome, enumerable: true, writable: false, configurable: false },
      partial: { value: partial, enumerable: true, writable: false, configurable: false },
    });
  }
}

/** Settle observation independently of executor cooperation and signal its local client. */
export async function withLxdDeadline<T>(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  observe: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const context = lxdDeadlineContext.getStore();
  if (context?.expired) throw context.expired;
  const controller = new AbortController();
  let remaining = BigInt(Math.ceil(timeoutMs));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectAbort: (reason: unknown) => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const onAbort = (): void => {
    rejectAbort(controller.signal.reason);
  };
  const onCallerAbort = (): void => {
    controller.abort(signal?.reason);
  };
  controller.signal.addEventListener('abort', onAbort, { once: true });
  signal?.addEventListener('abort', onCallerAbort, { once: true });
  if (signal?.aborted) onCallerAbort();
  const schedule = (): void => {
    const interval = Number(remaining > 2_147_483_647n ? 2_147_483_647n : remaining);
    timer = setTimeout(() => {
      remaining -= BigInt(interval);
      if (remaining <= 0n) {
        const error = markLibraryError(new LxdOperationDeadlineError('operation', 'not-applied'));
        if (context && !context.expired) {
          context.expired = error;
          if (context.partial)
            context.expiredPartial = Array.isArray(context.partial)
              ? [...(context.partial as readonly PrepareOutcome[])]
              : { ...(context.partial as ApplyResult) };
        }
        controller.abort(error);
      } else schedule();
    }, interval);
  };
  schedule();
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return observe(controller.signal);
      }),
      aborted,
    ]);
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', onAbort);
    signal?.removeEventListener('abort', onCallerAbort);
  }
}
