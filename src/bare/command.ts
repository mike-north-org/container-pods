/** Isolated interpreter invocation and version negotiation for bare node operations. */
import type { Exec, ExecRequest, ExecResult } from '../exec.js';
import { markLibraryError } from '../error-ownership.js';
import { BarePythonVersionError } from './error.js';
import { providerError } from '../mutation-error.js';

/** Environment shared by trusted node programs before guest admission. */
export const bareEnvironment = {
  PATH: '/usr/bin:/bin',
  LC_ALL: 'C',
} as const;

/** Python predicate for the minimum version required by bare node operations. */
export const barePythonSupported = 'sys.version_info[:2] >= (3, 12)';

/** Refuse before importing helper dependencies or touching managed paths. */
const versionCheck = String.raw`
import sys
if not (${barePythonSupported}):
    print('python-version:' + '.'.join(map(str, sys.version_info[:3])))
    sys.exit(78)
`;

/** Run inline source without importing modules from the caller environment or guest workspace. */
export async function runBarePython(
  exec: Exec,
  python: string,
  source: string,
  operands: readonly string[],
  options?: Pick<ExecRequest, 'cwd' | 'stdin' | 'captureOutputBytes'>,
): Promise<ExecResult> {
  const result = await exec({
    ...options,
    command: python,
    // Keep the helper inside a string so older interpreters reach the version
    // guard before they need to parse the helper's syntax.
    args: ['-I', '-S', '-B', '-c', versionCheck + `exec(${JSON.stringify(source)})`, ...operands],
    env: bareEnvironment,
  });
  const version = /^python-version:(\d+\.\d+\.\d+)\n$/.exec(result.stdout)?.[1];
  if (result.exitCode === 78 && version !== undefined) {
    throw markLibraryError(new BarePythonVersionError(python, version));
  }
  return result;
}

/** Run a management command through the supplied executor and reject failure. */
export async function runBareCommand(
  exec: Exec,
  python: string,
  source: string,
  operands: readonly string[],
  stdin?: string,
): Promise<ExecResult> {
  const result = await runBarePython(exec, python, source, operands, { stdin });
  if (result.exitCode !== 0)
    throw providerError('Bare command failed', result.stderr || result.signal || result.exitCode);
  return result;
}
