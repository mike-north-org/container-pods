/** Lexical validation of caller-supplied node paths for bare providers. */
import { posix } from 'node:path';

/**
 * Reject ambiguous paths before a node command receives them. This checks only
 * syntax; callers must also account for symlinks and concurrent filesystem changes.
 */
export function validateBarePath(path: string): void {
  if (
    typeof path !== 'string' ||
    !posix.isAbsolute(path) ||
    path.includes('\0') ||
    path.split('/').some((component) => component === '.' || component === '..')
  ) {
    throw new TypeError('Invalid node path');
  }
}

/** Normalize a valid node path without resolving it on the caller's host. */
export function normalizeBarePath(path: string): string {
  validateBarePath(path);
  return posix.normalize(path).replace(/\/$/, '') || '/';
}
