/** Pod state, staging and archives are managed entirely on the node. */
import { randomUUID } from 'node:crypto';
import { markLibraryError } from '../error-ownership.js';
import { posix } from 'node:path';
import { invokeExec, type Exec, type ExecRequest } from '../exec.js';
import { PodReplacedError } from '../pod-driver.js';
import { runBareCommand, runBarePython } from './command.js';
import {
  BareDrainRefusedError,
  BareJournalError,
  BareLockError,
  BareQuarantineError,
} from './error.js';
import { filesystem } from './filesystem-source.js';
import { parseProviderJson, providerError, withProviderDiagnostic } from '../mutation-error.js';
import { dispatchMutation, observeExecutor, preEffectRefusal } from '../invocation-boundary.js';

/** A transport failure whose original rejection must remain distinguishable. */
export class BareExecError extends BareLockError {
  /** Original executor rejection, including non-Error values. */
  readonly rejection: unknown;
  constructor(path: string, rejection: unknown) {
    super(path, { cause: rejection });
    this.rejection = rejection;
  }
}

/** The helper reported that it could not acquire the lock before making changes. */
export class BareLockRefusedError extends BareLockError {}

/** Reserved path for ownership of all mutations and guest admission for one pod. */
export function bareLockPath(root: string, name: string): string {
  return posix.join(root, `.container-pods-${name}.lock`);
}

/** Map trusted node control receipts to the artifacts whose ownership needs attention. */
export function bareControlError(root: string, name: string, receipt: string) {
  if (receipt === 'lock-refused')
    return withProviderDiagnostic(new BareLockRefusedError(bareLockPath(root, name)), receipt);
  if (receipt === 'lock-error')
    return withProviderDiagnostic(new BareLockError(bareLockPath(root, name)), receipt);
  if (receipt === 'journal-error') {
    return withProviderDiagnostic(
      new BareJournalError(posix.join(root, `.container-pods-${name}.stage`)),
      receipt,
    );
  }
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
    const mutating = [
      'create',
      'start',
      'stop',
      'remove',
      'prepare-restart',
      'finish-restart',
      'setting',
      'metadata',
      'export',
      'prepare-import',
      'finish-import',
    ].includes(operation);
    const transportExec: Exec = (request) =>
      (mutating
        ? dispatchMutation(() => observeExecutor(() => invokeExec(exec, request)))
        : observeExecutor(() => invokeExec(exec, request))
      ).catch((cause: unknown) => {
        // A missing reply leaves lock ownership uncertain.
        throw new BareExecError(lock, cause);
      });
    const result = await runBarePython(transportExec, python, source, args, {
      stdin,
      ...(operation === 'admit' ? { captureOutputBytes: true } : {}),
    });
    // Admission's stdout is entirely guest-owned. Only management uses it for receipts.
    if (operation === 'admit') return result;
    if (result.exitCode === 1 && result.stdout.endsWith('\n')) {
      const error = bareControlError(root, name, result.stdout.slice(0, -1));
      if (error) throw error;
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
      operation === 'remove' &&
      result.exitCode === 4 &&
      result.stdout.startsWith('quarantine-error:')
    ) {
      const path: unknown = parseProviderJson(result.stdout.slice('quarantine-error:'.length));
      // The error message names this path, so accept only this pod's reserved entry.
      if (typeof path === 'string' && path.startsWith(posix.join(root, name, '.quarantine-')))
        throw markLibraryError(new BareQuarantineError(path));
    }
    if (operation === 'remove' && result.exitCode === 3) {
      if (result.stdout.startsWith('drain-refused:')) {
        const value: unknown = parseProviderJson(result.stdout.slice('drain-refused:'.length));
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const observation = value as Record<string, unknown>;
          if (observation.status === 'not-drained')
            throw preEffectRefusal(markLibraryError(new BareDrainRefusedError('live')));
          if (observation.status === 'undetermined' && typeof observation.reason === 'string')
            throw preEffectRefusal(
              markLibraryError(new BareDrainRefusedError('unknown', observation.reason)),
            );
        }
      }
    }
    if (result.exitCode === 2 && result.stdout.startsWith('replaced:')) {
      const pair = parseProviderJson(result.stdout.slice('replaced:'.length));
      const [expected, actual] = Array.isArray(pair) ? (pair as unknown[]) : [];
      if (
        typeof expected === 'string' &&
        operands[0] === `expected:${expected}` &&
        (actual === null || typeof actual === 'string')
      )
        throw preEffectRefusal(
          markLibraryError(new PodReplacedError(expected, actual ?? undefined)),
        );
    }
    if (
      ['create', 'export', 'finish-import'].includes(operation) &&
      result.stdout.startsWith('published\n')
    ) {
      return result.stdout;
    }
    if (result.signal) {
      throw markLibraryError(new BareLockError(bareLockPath(root, name), { cause: result.signal }));
    }
    if (result.exitCode !== 0) {
      throw providerError(
        `Bare ${operation} failed`,
        result.stderr || result.signal || result.exitCode,
      );
    }
    return result.stdout;
  };
}
