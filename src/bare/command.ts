/** Checked node commands used for bare-provider filesystem operations. */
import type { Exec, ExecRequest, ExecResult } from '../exec.js';

/** Run a management command through the supplied executor and reject failure. */
export async function runBareCommand(exec: Exec, request: ExecRequest): Promise<ExecResult> {
  const result = await exec(request);
  if (result.exitCode !== 0)
    throw new Error(
      `${request.command} failed: ${result.stderr || result.signal || String(result.exitCode)}`,
    );
  return result;
}
