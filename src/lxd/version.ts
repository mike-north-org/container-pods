/** Identify releases whose instance update lock covers the ETag check. */
import type { Exec } from '../exec.js';
import { markLibraryError } from '../error-ownership.js';
import { parseProviderJson } from '../mutation-error.js';
import { requestLxd } from './http.js';
import type { LxdRemote } from './remote.js';

/** An instance update cannot safely be made on this server release. @public */
export class UnsupportedLxdVersionError extends Error {}

/** Check the daemon serving an instance before relying on conditional updates. */
export async function requireConditionalInstanceWrites(
  exec: Exec,
  remote: LxdRemote,
  project: string,
  location?: string,
): Promise<void> {
  const target = location ? `&target=${encodeURIComponent(location)}` : '';
  const response = await requestLxd(
    exec,
    remote,
    `/1.0?project=${encodeURIComponent(project)}${target}`,
  );
  if (response.status !== 200) throw new Error('Cannot inspect LXD server version');
  const data = parseProviderJson(response.body);
  if (
    typeof data !== 'object' ||
    data === null ||
    !('metadata' in data) ||
    typeof data.metadata !== 'object' ||
    data.metadata === null ||
    !('environment' in data.metadata) ||
    typeof data.metadata.environment !== 'object' ||
    data.metadata.environment === null ||
    !('server_version' in data.metadata.environment) ||
    typeof data.metadata.environment.server_version !== 'string'
  )
    throw new Error('Invalid LXD server version');
  if (!supportsConditionalInstanceWrites(data.metadata.environment.server_version))
    throw markLibraryError(new UnsupportedLxdVersionError('Unsupported LXD server version'));
  if (
    !location &&
    (!('server_clustered' in data.metadata.environment) ||
      data.metadata.environment.server_clustered !== false)
  )
    throw new Error('Cluster instance location unavailable');
}

/** Determine whether a release protects instance update preconditions. */
export function supportsConditionalInstanceWrites(version: string): boolean {
  // The lock first shipped in 5.18 and was backported to 5.0.3:
  // https://github.com/canonical/lxd/commit/c65cf36ae295a667e1d35c6079ed3be2dc11d674
  // https://github.com/canonical/lxd/commit/fa575ec47a1056df5e5761ae5257f4fac689445a
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3] ?? 0);
  return major > 5 || (major === 5 && (minor >= 18 || (minor === 0 && patch >= 3)));
}
