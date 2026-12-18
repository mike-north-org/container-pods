/** Attempt every independently reserved name even when cleanup fails. */
/** Prevent new creates during teardown and wait for already-started creates. */
export class CreationTracker {
  private readonly pending = new Set<Promise<unknown>>();
  private closing = false;

  /** Register an operation before it can create an instance. */
  track<T>(start: () => Promise<T>): Promise<T> {
    if (this.closing) throw new Error('Cleanup has started');
    const operation = start();
    this.pending.add(operation);
    void operation.then(
      () => this.pending.delete(operation),
      () => this.pending.delete(operation),
    );
    return operation;
  }

  /** Close admission and wait for every tracked operation to settle. */
  async settle(): Promise<void> {
    this.closing = true;
    await Promise.allSettled([...this.pending]);
  }
}

/** Attempt every independently reserved name even when cleanup fails. */
export async function cleanupNames(
  names: Iterable<string>,
  remove: (name: string) => Promise<void>,
): Promise<void> {
  const errors: unknown[] = [];
  for (const name of names) {
    try {
      await remove(name);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Could not clean up all test instances');
}

/** Attempt removal when an observation is unavailable, rather than abandoning cleanup. */
export async function removeIfPresent(
  name: string,
  exists: (name: string) => Promise<boolean>,
  remove: (name: string) => Promise<void>,
): Promise<void> {
  let present = true;
  try {
    present = await exists(name);
  } catch {
    // An observation failure cannot establish absence.
  }
  if (present) await remove(name);
}
