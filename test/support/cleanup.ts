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
