/** Run a validated host request within the privileged lock holder. */
import type { Exec } from '../exec.js';
import { runBootstrapHost } from './bootstrap-host.js';
import type { InitializationObservation } from './bootstrap-initialize.js';
import { decodeBootstrapHostInput } from './bootstrap-wire.js';

/** Execute ordered stages and encode only their structured outcomes. */
export async function executeBootstrapWorker(
  input: string,
  exec: Exec,
  baseline: unknown,
  read: () => Promise<InitializationObservation>,
): Promise<string> {
  const options = decodeBootstrapHostInput(input);
  const result = await runBootstrapHost(exec, options, baseline, read);
  return JSON.stringify(result);
}
