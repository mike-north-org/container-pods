/** Bound local observation without cancelling the daemon's accepted operation. */
import { markLibraryError } from '../error-ownership.js';

/** Observation expired without determining the daemon operation's outcome. */
export class LxdOperationDeadlineError extends Error {
  constructor(operation = 'operation') {
    super(`LXD ${operation} observation timed out`);
  }
}

/** Settle observation independently of executor cooperation and signal its local client. */
export async function withLxdDeadline<T>(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  observe: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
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
      if (remaining <= 0n) controller.abort(markLibraryError(new LxdOperationDeadlineError()));
      else schedule();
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
