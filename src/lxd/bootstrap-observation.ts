/** Compare requested initialization data with independently observed LXD state. */
import type { BootstrapPreseed } from './bootstrap-preseed.js';

/** A complete set of observations required to establish requested state. */
export interface BootstrapObservation {
  readonly config: unknown;
  readonly storagePools: unknown;
  readonly networks: unknown;
  readonly profiles: unknown;
  readonly projects: unknown;
}

/** Every collection and its resource identities must be complete before comparison. */
export function isCompleteBootstrapObservation(value: BootstrapObservation): boolean {
  const stringMap = (item: unknown): boolean =>
    typeof item === 'object' &&
    item !== null &&
    !Array.isArray(item) &&
    Object.values(item).every((entry: unknown) => typeof entry === 'string');
  if (!stringMap(value.config)) return false;
  for (const kind of ['storagePools', 'networks', 'profiles', 'projects'] as const) {
    const items = value[kind];
    if (!Array.isArray(items)) return false;
    const names = new Set<string>();
    for (const item of items as unknown[]) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return false;
      const row = item as Record<string, unknown>;
      if (
        typeof row.name !== 'string' ||
        !row.name ||
        names.has(row.name) ||
        !stringMap(row.config)
      )
        return false;
      names.add(row.name);
      if (
        kind === 'storagePools' &&
        (typeof row.driver !== 'string' || typeof row.status !== 'string')
      )
        return false;
      if (
        kind === 'networks' &&
        (typeof row.type !== 'string' ||
          typeof row.status !== 'string' ||
          typeof row.managed !== 'boolean')
      )
        return false;
      if (
        kind === 'profiles' &&
        (typeof row.devices !== 'object' ||
          row.devices === null ||
          Array.isArray(row.devices) ||
          !Object.values(row.devices).every(stringMap))
      )
        return false;
    }
  }
  return true;
}

/** Compare only requested leaves while requiring every requested container to exist. */
function contains(wanted: unknown, actual: unknown): boolean {
  if (typeof wanted !== 'object' || wanted === null) return wanted === actual;
  if (
    Array.isArray(wanted) ||
    typeof actual !== 'object' ||
    actual === null ||
    Array.isArray(actual)
  )
    return false;
  const observed = actual as Record<string, unknown>;
  return Object.entries(wanted).every(
    ([key, value]) => Object.hasOwn(observed, key) && contains(value, observed[key]),
  );
}

/** A matching resource is unique, ready, and retains each caller-requested value. */
function collection(
  wanted: readonly { readonly name: string }[],
  value: unknown,
  kind: string,
): boolean {
  if (!Array.isArray(value)) return false;
  const entries: Record<string, unknown>[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return false;
    const record = item as Record<string, unknown>;
    if (typeof record.name !== 'string') return false;
    entries.push(record);
  }
  return wanted.every((item) => {
    const matches = entries.filter((entry) => entry.name === item.name);
    const entry = matches[0];
    if (matches.length !== 1 || entry === undefined) return false;
    if ((kind === 'pool' || kind === 'network') && entry.status !== 'Created') return false;
    if (kind === 'network' && entry.managed !== true) return false;
    return contains(item, entry);
  });
}

/** Matching proves requested presence only; it does not establish a pristine daemon. */
export function matchesBootstrapPreseed(
  wanted: BootstrapPreseed,
  observed: BootstrapObservation,
): boolean {
  return (
    contains(wanted.config, observed.config) &&
    collection(wanted.storagePools, observed.storagePools, 'pool') &&
    collection(wanted.networks, observed.networks, 'network') &&
    collection(wanted.profiles, observed.profiles, 'profile') &&
    collection(wanted.projects, observed.projects, 'project')
  );
}
