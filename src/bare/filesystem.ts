/** Pod state, staging and archives are managed entirely on the node. */
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { Exec, ExecRequest } from '../exec.js';
import { runBareCommand, runBarePython } from './command.js';
import { BareJournalError, BareLockError, BarePythonVersionError } from './error.js';
import { filesystem } from './filesystem-source.js';

/** Reserved path for ownership of all mutations and guest admission for one pod. */
export function bareLockPath(root: string, name: string): string {
  return posix.join(root, `.container-pods-${name}.lock`);
}

/** Bind the per-pod helper protocol to one node, including uncertain lock outcomes. */
export function bareNode(exec: Exec, python: string, root: string, platform: 'macos' | 'linux') {
  return async (
    source: string,
    operation: string,
    name: string,
    operands: readonly string[],
    stdin?: ExecRequest['stdin'],
    holder: string = randomUUID(),
  ) => {
    const args = [operation, root, name, holder, platform, ...operands];
    if (operation === 'list') return runBareCommand(exec, python, source, args);
    const lock = bareLockPath(root, name);
    const result = await runBarePython(exec, python, source, args, { stdin }).catch(
      (cause: unknown) => {
        // The node may still be running the helper after the executor rejects.
        if (cause instanceof BarePythonVersionError) throw cause;
        throw new BareLockError(lock, { cause });
      },
    );
    if (result.exitCode === 1 && result.stdout === 'lock-error\n') throw new BareLockError(lock);
    if (result.exitCode === 1 && result.stdout === 'journal-error\n') {
      throw new BareJournalError(posix.join(root, `.container-pods-${name}.stage`));
    }
    return result;
  };
}

/** Bind management operations to the node and recognize publication receipts. */
export function bareFilesystem(node: ReturnType<typeof bareNode>, root: string) {
  return async (
    operation: string,
    name: string,
    operands: readonly string[] = [],
    stdin?: string,
    holder?: string,
  ): Promise<string> => {
    const result = await node(filesystem, operation, name, operands, stdin, holder);
    if (
      ['create', 'export', 'finish-import'].includes(operation) &&
      result.stdout.startsWith('published\n')
    ) {
      return result.stdout;
    }
    if (result.signal) {
      throw new BareLockError(bareLockPath(root, name), { cause: result.signal });
    }
    if (result.exitCode !== 0) {
      throw new Error(`Bare ${operation} failed: ${result.stderr || String(result.exitCode)}`);
    }
    return result.stdout;
  };
}
