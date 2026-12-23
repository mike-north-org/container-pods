/** Track error instances constructed by the library, independently of their class. */
const owned = new WeakSet<Error>();

/** Mark a newly constructed error before exposing it to caller-controlled code. */
export function markLibraryError<T extends Error>(error: T): T {
  owned.add(error);
  return error;
}

/** Determine whether this exact error instance was constructed by the library. */
export function isLibraryError(error: unknown): error is Error {
  return typeof error === 'object' && error !== null && owned.has(error as Error);
}
