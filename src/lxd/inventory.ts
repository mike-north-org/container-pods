/** Decode LXD inventory into provider-neutral pod observations. */
import { validateInstanceName } from './name.js';
import type { PodInfo, PodStatus } from '../pod-driver.js';

function optionalObject(value: unknown): Record<string, unknown> | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid LXD network state');
  return value as Record<string, unknown>;
}

/** Reject ambiguous or malformed inventory instead of guessing an identity. */
export function parseInventory(output: string): PodInfo[] {
  const entries: unknown = JSON.parse(output);
  if (!Array.isArray(entries)) throw new Error('Invalid LXD inventory');
  const seen = new Set<string>();
  return (entries as unknown[]).map((value) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error('Invalid LXD instance');
    }
    const entry = value as Record<string, unknown>;
    const { name, type, status, config } = entry;
    if (
      typeof name !== 'string' ||
      type !== 'container' ||
      typeof status !== 'string' ||
      typeof config !== 'object' ||
      config === null ||
      Array.isArray(config)
    ) {
      throw new Error('Invalid LXD instance');
    }
    validateInstanceName(name);
    if (seen.has(name)) throw new Error('Ambiguous LXD instance');
    seen.add(name);
    const metadata: Record<string, string> = {};
    for (const [key, item] of Object.entries(config)) {
      if (typeof item !== 'string') throw new Error('Invalid LXD configuration');
      metadata[key] = item;
    }
    const normalized: PodStatus =
      status === 'Running'
        ? 'running'
        : status === 'Stopped'
          ? 'stopped'
          : status === 'Frozen'
            ? 'frozen'
            : 'other';
    const id = metadata['volatile.uuid'];
    const state = optionalObject(entry['state']);
    const network = optionalObject(state?.['network']);
    const nic = optionalObject(network?.['eth0']);
    const addresses = nic?.['addresses'];
    if (addresses != null && !Array.isArray(addresses)) throw new Error('Invalid LXD addresses');
    let ipv4: string | undefined;
    for (const value of (addresses ?? []) as unknown[]) {
      const address = optionalObject(value);
      if (
        !address ||
        typeof address['family'] !== 'string' ||
        typeof address['address'] !== 'string'
      ) {
        throw new Error('Invalid LXD address');
      }
      if (address['family'] === 'inet' && ipv4 === undefined) ipv4 = address['address'];
    }
    return {
      name,
      status: normalized,
      rawStatus: status,
      metadata,
      ...(id === undefined ? {} : { instanceId: id }),
      ...(ipv4 === undefined ? {} : { ipv4 }),
    };
  });
}
