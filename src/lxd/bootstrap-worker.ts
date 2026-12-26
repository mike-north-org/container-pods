/** Run a validated host request within the privileged lock holder. */
import type { Exec } from '../exec.js';
import { bootstrapDeadline } from './bootstrap-deadline.js';
import { runBootstrapHost } from './bootstrap-host.js';
import type { InitializationObservation } from './bootstrap-initialize.js';
import { decodeBootstrapHostInput } from './bootstrap-wire.js';

/** Execute ordered stages and encode only their structured outcomes. */
export async function executeBootstrapWorker(
  input: string,
  exec: Exec,
  baseline: unknown,
  read: (exec: Exec) => Promise<InitializationObservation>,
  termination?: AbortSignal,
): Promise<string> {
  const options = decodeBootstrapHostInput(input);
  const deadline =
    options.hostTimeoutSeconds === undefined && termination === undefined
      ? undefined
      : bootstrapDeadline(exec, options.hostTimeoutSeconds, termination);
  const boundedExec = deadline?.exec ?? exec;
  try {
    const result = await runBootstrapHost(boundedExec, options, baseline, () => read(boundedExec));
    if (termination?.aborted) throw new Error('Worker terminated');
    if (!deadline?.expired()) return JSON.stringify(result);
    return JSON.stringify({
      ...result,
      outcomes: result.outcomes.map((outcome) =>
        (outcome.status === 'failed' || outcome.status === 'unverified') &&
        outcome.reason !== 'aborted'
          ? { ...outcome, reason: 'timed-out' }
          : outcome,
      ),
    });
  } finally {
    deadline?.close();
  }
}
