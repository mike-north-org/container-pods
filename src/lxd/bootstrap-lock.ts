/** Build the host-local lock scope shared by cooperating bootstrap runs. */
import type { ExecRequest } from '../exec.js';

/** Reserved for flock acquisition failure; the worker exits with zero or one. */
export const bootstrapLockConflictExitCode = 75;

/** Execute a library-owned helper while holding an exclusive lock for its lifetime. */
export function lockedBootstrapRequest(
  helper: readonly string[],
  input: string | Uint8Array,
  signal?: AbortSignal,
  lockWaitSeconds?: number,
): ExecRequest {
  return {
    command: 'flock',
    args: [
      '--exclusive',
      '--close',
      ...(lockWaitSeconds === undefined
        ? []
        : [
            '--wait',
            String(lockWaitSeconds),
            '--conflict-exit-code',
            String(bootstrapLockConflictExitCode),
          ]),
      '/run/container-pods-lxd-bootstrap.lock',
      'node',
      ...helper,
    ],
    stdin: typeof input === 'string' ? input : Uint8Array.from(input),
    signal,
    killProcessGroup: true,
  };
}
