/** Common mutation evidence for internal Docker operations. */
/** Evidence for one complete invocation, including both legs of launch or restart. */
type Outcome = 'not-applied' | 'failed' | 'indeterminate';
/** A classified failure preserving its original diagnostic. @internal */
export class DockerMutationError extends Error {
  constructor(
    /** Effect evidence across all writes in this call. */
    readonly outcome: Outcome,
    cause: unknown,
    /** Machine-readable reason when known. */
    readonly reason = 'operation',
  ) {
    super('Docker mutation ' + outcome, { cause });
  }
}
