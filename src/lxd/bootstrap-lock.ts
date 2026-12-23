/** Build the host-local lock scope shared by cooperating bootstrap runs. */
import type { ExecRequest } from '../exec.js';

/** Execute a library-owned helper while holding an exclusive lock for its lifetime. */
export function lockedBootstrapRequest(
  helper: readonly string[],
  input: string | Uint8Array,
  signal?: AbortSignal,
): ExecRequest {
  return {
    command: 'flock',
    args: ['--exclusive', '/run/lock/container-pods-lxd-bootstrap.lock', 'node', ...helper],
    stdin: typeof input === 'string' ? input : Uint8Array.from(input),
    signal,
    killProcessGroup: true,
  };
}
