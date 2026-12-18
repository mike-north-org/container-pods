/** Pod state, staging and archives are managed entirely on the node. */
import type { Exec } from '../exec.js';
import { runBareCommand } from './command.js';
import { filesystem } from './filesystem-source.js';

/** Reserved path for ownership of all mutations and guest admission for one pod. */
export function bareLockPath(root: string, name: string): string {
  return `${root === '/' ? '' : root}/.container-pods-${name}.lock`;
}

/** Bind the filesystem protocol to the selected interpreter and root. */
export function bareFilesystem(exec: Exec, python: string, root: string) {
  return async (
    operation: string,
    name: string,
    operands: readonly string[] = [],
    stdin?: string,
  ): Promise<string> => {
    const result = await runBareCommand(
      exec,
      python,
      filesystem,
      [operation, root, name, ...operands],
      stdin,
    );
    return result.stdout;
  };
}
