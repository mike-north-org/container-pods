/** Submit native CLI requests without changing the executor's client environment. */
import type { Exec, ExecResult } from '../exec.js';
import { providerError } from '../mutation-error.js';

/** One request selects its own daemon and project through the host client. */
export async function ambientCommand(
  exec: Exec,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<ExecResult> {
  signal?.throwIfAborted();
  const result = await exec({ command: 'lxc', args, ...(signal === undefined ? {} : { signal }) });
  if (result.exitCode !== 0 || result.signal !== null)
    throw providerError('lxc failed', result.stderr || result.signal);
  return result;
}
