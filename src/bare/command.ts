/** Checked node commands used for bare-provider filesystem operations. */
import type { Exec, ExecRequest, ExecResult } from '../exec.js';

/** Environment shared by trusted node programs before guest admission. */
export const bareEnvironment = {
  PATH: '/usr/bin:/bin',
  LC_ALL: 'C',
  // Node propagates this variable even when spawn receives an explicit env.
  NODE_V8_COVERAGE: '',
} as const;

/** Run a management command through the supplied executor and reject failure. */
export async function runBareCommand(exec: Exec, request: ExecRequest): Promise<ExecResult> {
  const result = await exec(request);
  if (result.exitCode !== 0)
    throw new Error(
      `${request.command} failed: ${result.stderr || result.signal || String(result.exitCode)}`,
    );
  return result;
}
