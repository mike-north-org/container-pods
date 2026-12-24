/** Decode the root volume association and its provider-assigned incarnation identity. */
import type { Exec } from '../exec.js';
import { markLibraryError } from '../error-ownership.js';
import { providerError } from '../mutation-error.js';

/** The volume endpoint explicitly denied visibility or reported absence. */
export class LxdVolumeObservationError extends Error {
  constructor(
    readonly reason: 'denied' | 'absent',
    /** Untrusted provider output; it may contain submitted configuration. */
    readonly providerDiagnostic: string,
  ) {
    super('LXD volume observation failed');
  }
}

/** Read the root volume on the same project and remote as the instance observation. */
export async function readRootVolumeIdentity(
  exec: Exec,
  instance: Readonly<Record<string, unknown>>,
  name: string,
  project: string,
  remote?: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const pool = rootVolumePool(instance);
  const path = `/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/container/${encodeURIComponent(name)}?project=${encodeURIComponent(project)}`;
  const result = await exec({
    command: 'lxc',
    args: ['query', '--', remote === undefined ? path : `${remote}:${path}`],
    ...(signal === undefined ? {} : { signal }),
  });
  if (result.exitCode !== 0 && result.signal === null) {
    const message = result.stderr.trim();
    if (/^Error: (?:not authorized|permission denied|forbidden)$/i.test(message))
      throw markLibraryError(new LxdVolumeObservationError('denied', message));
    if (/^Error: (?:not found|storage volume not found|storage pool not found)$/i.test(message))
      throw markLibraryError(new LxdVolumeObservationError('absent', message));
  }
  if (result.exitCode !== 0 || result.signal !== null)
    throw providerError('LXD volume observation failed', result.stderr);
  let data: unknown;
  try {
    data = JSON.parse(result.stdout);
  } catch (error) {
    throw providerError('Invalid LXD volume response', error);
  }
  return volumeIdentity(data);
}

/** Require a single root disk with an explicit storage pool. */
export function rootVolumePool(instance: Readonly<Record<string, unknown>>): string {
  const devices = instance['expanded_devices'];
  if (typeof devices !== 'object' || devices === null || Array.isArray(devices))
    throw new TypeError('Invalid expanded devices');
  const roots = Object.values(devices).filter(
    (value) =>
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      (value as Record<string, unknown>)['type'] === 'disk' &&
      (value as Record<string, unknown>)['path'] === '/',
  ) as Record<string, unknown>[];
  const pool = roots[0]?.['pool'];
  if (roots.length !== 1 || typeof pool !== 'string' || !pool)
    throw new TypeError('Invalid root disk');
  return pool;
}

/** Return a volume's stored UUID, leaving unavailable identities absent. */
export function volumeIdentity(volume: unknown): string | undefined {
  if (
    typeof volume !== 'object' ||
    volume === null ||
    !('config' in volume) ||
    typeof volume.config !== 'object' ||
    volume.config === null ||
    Array.isArray(volume.config)
  )
    throw new TypeError('Invalid volume');
  const id: unknown = (volume.config as Record<string, unknown>)['volatile.uuid'];
  if (id === undefined) return undefined;
  if (typeof id !== 'string' || !id) throw new TypeError('Invalid volume identity');
  return id;
}
