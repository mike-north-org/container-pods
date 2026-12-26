/** Bound command observation while signalling the whole command process group. */
import type { Exec } from '../exec.js';

/** Signals that a deadline refused a command before the executor was invoked. */
export class BootstrapDeadlineBeforeDispatch extends Error {
  constructor() {
    super('Host deadline expired');
  }
}

/** A worker-wide deadline refuses commands after expiry and can release its timer. */
export function bootstrapDeadline(
  exec: Exec,
  seconds: number,
): { exec: Exec; close: () => void; readonly expired: () => boolean } {
  const controller = new AbortController();
  const error = new Error('Host deadline expired');
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout>;
  const schedule = (): void => {
    const remaining = seconds * 1000 - (performance.now() - started);
    if (remaining <= 0) controller.abort(error);
    else timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
  };
  schedule();
  return {
    exec: async (request) => {
      if (!controller.signal.aborted && performance.now() - started >= seconds * 1000)
        controller.abort(error);
      if (controller.signal.aborted) throw new BootstrapDeadlineBeforeDispatch();
      const signal = request.signal
        ? AbortSignal.any([request.signal, controller.signal])
        : controller.signal;
      let onExpire: () => void = () => undefined;
      const expired = new Promise<never>((_, reject) => {
        onExpire = () => {
          reject(error);
        };
        controller.signal.addEventListener('abort', onExpire, { once: true });
      });
      try {
        return await Promise.race([
          exec({ ...request, signal, killProcessGroup: true, killSignal: 'SIGTERM' }),
          expired,
        ]);
      } finally {
        controller.signal.removeEventListener('abort', onExpire);
      }
    },
    close: () => {
      clearTimeout(timer);
    },
    expired: () => controller.signal.aborted,
  };
}
