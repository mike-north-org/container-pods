/** Submit native CLI requests without changing the executor's client environment. */
import type { Exec, ExecResult } from '../exec.js';

/** One request selects its own daemon and project through the host client. */
export async function ambientCommand(
  exec: Exec,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<ExecResult> {
  signal?.throwIfAborted();
  const result = await exec({ command: 'lxc', args, ...(signal === undefined ? {} : { signal }) });
  if (result.exitCode !== 0) throw new Error(`lxc failed: ${result.stderr}`);
  return result;
}
