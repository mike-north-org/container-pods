/** Coordinate caller-selected local LXD installation and initialization. */
import { dispatchBootstrapHost } from './bootstrap-dispatch.js';
import { loadBootstrapHelper } from './bootstrap-helper.js';
import { validateBootstrapOptions, type LxdBootstrapOptions } from './bootstrap-options.js';
import type { BootstrapOutcome } from './bootstrap-outcome.js';

/** Run the ordered bootstrap steps under host-local exclusion and report observed outcomes. @public */
export async function bootstrapLxd(
  options: LxdBootstrapOptions,
): Promise<readonly BootstrapOutcome[]> {
  return await dispatchBootstrapHost(validateBootstrapOptions(options), loadBootstrapHelper());
}
