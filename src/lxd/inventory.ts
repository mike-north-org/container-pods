/** Decode LXD inventory into provider-neutral pod observations. */
import { validateInstanceName } from './name.js';
import { markLibraryError } from '../error-ownership.js';
import type { PodInfo, PodStatus, PodIPv4Address } from '../pod-driver.js';
import { isIP } from 'node:net';
import { parseProviderJson } from '../mutation-error.js';

function optionalObject(value: unknown): Record<string, unknown> | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid LXD network state');
  return value as Record<string, unknown>;
}

/** Validate a Linux interface name before using it as a network-state key. */
function validInterfaceName(value: string): boolean {
  return (
    value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= 15 &&
    value !== '.' &&
    value !== '..' &&
    !/[\s/:\p{Cc}]/u.test(value)
  );
}

/** A validated container and the raw fields from the same provider observation. */
interface InventoryEntry {
  readonly pod: PodInfo;
  readonly fields: Readonly<Record<string, unknown>>;
}

/** Reject ambiguous or malformed inventory instead of guessing an identity. */
function validatedInventory(
  output: string,
  exact?: { name: string; project: string },
): InventoryEntry[] {
  try {
    return decodeInventory(output, exact);
  } catch (error) {
    if (error instanceof LxdInventoryError || error instanceof LxdWrongInstanceTypeError)
      throw error;
    throw markLibraryError(new LxdInventoryError('invalid-response'));
  }
}

/** Project the validated container inventory into the portable shape. */
export function parseInventory(
  output: string,
  exact?: { name: string; project: string },
): PodInfo[] {
  return validatedInventory(output, exact).map(({ pod }) => pod);
}

/** Retain provider configuration bound to the same exact identity and status observation. */
export function parseExactInventory(
  output: string,
  name: string,
  project: string,
): InventoryEntry | undefined {
  return validatedInventory(output, { name, project })[0];
}

/** Select an exact ambient result without inferring the client's current project. */
export function parseAmbientExactInventory(output: string, name: string): PodInfo | undefined {
  let entries: unknown;
  try {
    entries = JSON.parse(output);
  } catch {
    throw new LxdInventoryError('invalid-response');
  }
  if (!Array.isArray(entries)) throw new LxdInventoryError('invalid-response');
  if (
    entries.some(
      (entry: unknown) =>
        typeof entry !== 'object' ||
        entry === null ||
        Array.isArray(entry) ||
        !('name' in entry) ||
        typeof entry.name !== 'string',
    )
  )
    throw new LxdInventoryError('invalid-response');
  const matching = (entries as Record<string, unknown>[]).filter((entry) => entry['name'] === name);
  if (matching.length > 1) throw new LxdInventoryError('ambiguous');
  const entry = matching[0];
  if (!entry) return undefined;
  if (entry['type'] !== 'container') {
    if (typeof entry['type'] !== 'string' || !/^[a-z][a-z0-9-]*$/.test(entry['type']))
      throw new LxdInventoryError('invalid-response');
    throw new LxdAmbientWrongInstanceTypeError(name, entry['type']);
  }
  return parseInventory(JSON.stringify([entry]))[0];
}

/** The inventory did not establish a trustworthy observation. @public */
export class LxdInventoryError extends Error {
  /** Preserve evidence that inventory could not be trusted. */
  constructor(
    /** Why the inventory could not be trusted. */ readonly reason:
      'invalid-response' | 'ambiguous',
  ) {
    super(`Invalid LXD inventory: ${reason}`);
    this.name = 'LxdInventoryError';
  }
}

/** An exact instance exists but is not a container. @public */
export class LxdWrongInstanceTypeError extends Error {
  /** Identify the instance and its observed type. */
  constructor(
    /** Name of the instance found. */
    readonly instanceName: string,
    /** Project reported by the server, if known. */
    readonly project: string,
    /** Instance type reported by the provider. */
    readonly actualType: string,
  ) {
    super(`LXD instance ${instanceName} has an unexpected type`);
    this.name = 'LxdWrongInstanceTypeError';
  }
}

/** An ambient observation found a non-container without establishing project context. @public */
export class LxdAmbientWrongInstanceTypeError extends Error {
  /** Identify the ambient instance and its observed type. */
  constructor(
    /** Name of the instance found. */
    readonly instanceName: string,
    /** Instance type reported by the provider. */
    readonly actualType: string,
  ) {
    super(`LXD instance ${instanceName} is ${actualType}`);
    this.name = 'LxdAmbientWrongInstanceTypeError';
  }
}

function decodeInventory(
  output: string,
  exact?: { name: string; project: string },
): InventoryEntry[] {
  const entries = parseProviderJson(output);
  if (!Array.isArray(entries)) throw new Error('Invalid LXD inventory');
  if (exact && entries.length > 1) throw markLibraryError(new LxdInventoryError('ambiguous'));
  const seen = new Set<string>();
  return (entries as unknown[]).flatMap((value) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error('Invalid LXD instance');
    }
    const entry = value as Record<string, unknown>;
    const { name, type, status, config } = entry;
    if (typeof name !== 'string' || typeof type !== 'string' || !/^[a-z][a-z0-9-]*$/.test(type)) {
      throw new Error('Invalid LXD instance');
    }
    if (exact && name !== exact.name)
      throw markLibraryError(new LxdInventoryError('invalid-response'));
    // Project may be omitted by the server, but an explicit value must match the query.
    if (exact && 'project' in entry && entry['project'] !== exact.project)
      throw markLibraryError(new LxdInventoryError('invalid-response'));
    if (seen.has(name)) throw markLibraryError(new LxdInventoryError('ambiguous'));
    seen.add(name);
    if (
      !exact &&
      (typeof status !== 'string' ||
        typeof config !== 'object' ||
        config === null ||
        Array.isArray(config))
    )
      throw new Error('Invalid LXD instance');
    if (type !== 'container') {
      if (exact) throw markLibraryError(new LxdWrongInstanceTypeError(name, exact.project, type));
      return [];
    }
    validateInstanceName(name);
    if (
      typeof status !== 'string' ||
      typeof config !== 'object' ||
      config === null ||
      Array.isArray(config)
    )
      throw new Error('Invalid LXD instance');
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
    const state = optionalObject(entry['state']);
    const network = optionalObject(state?.['network']);
    const byInterface = new Map<string, string[]>();
    const observed: [string, PodIPv4Address[]][] = [];
    for (const [device, rawNic] of Object.entries(network ?? {})) {
      const nic = optionalObject(rawNic);
      if (!nic) throw new Error('Invalid LXD network device');
      const addresses = nic['addresses'];
      if (addresses != null && !Array.isArray(addresses)) throw new Error('Invalid LXD addresses');
      const ipv4: string[] = [];
      const all: PodIPv4Address[] = [];
      for (const value of (addresses ?? []) as unknown[]) {
        const address = optionalObject(value);
        if (
          !address ||
          typeof address['family'] !== 'string' ||
          typeof address['address'] !== 'string' ||
          typeof address['scope'] !== 'string' ||
          !['global', 'link', 'local'].includes(address['scope'])
        )
          throw new Error('Invalid LXD address');
        if (address['family'] === 'inet') {
          if (isIP(address['address']) !== 4) throw new Error('Invalid LXD IPv4 address');
          all.push({
            address: address['address'],
            scope: address['scope'] as PodIPv4Address['scope'],
          });
          if (address['scope'] === 'global') {
            ipv4.push(address['address']);
          }
        }
      }
      if (ipv4.length) byInterface.set(device, ipv4);
      observed.push([device, all]);
    }
    const devices = optionalObject(entry['expanded_devices']);
    const ipv4Entries: [string, string[]][] = [];
    for (const [key, raw] of Object.entries(devices ?? {})) {
      const device = optionalObject(raw);
      if (!device || typeof device['type'] !== 'string') throw new Error('Invalid LXD device');
      if (device['type'] !== 'nic') continue;
      const configured = device['name'];
      if (
        configured !== undefined &&
        (typeof configured !== 'string' || (configured !== '' && !validInterfaceName(configured)))
      )
        throw new Error('Invalid NIC interface');
      const iface = configured || metadata[`volatile.${key}.name`];
      if (iface === undefined || iface === '') continue;
      if (!validInterfaceName(iface)) throw new Error('Invalid NIC interface');
      const addresses = byInterface.get(iface);
      if (addresses) ipv4Entries.push([key, addresses]);
    }
    return [
      {
        fields: entry,
        pod: {
          name,
          status: normalized,
          rawStatus: status,
          metadata,
          ...(ipv4Entries.length ? { ipv4ByDevice: Object.fromEntries(ipv4Entries) } : {}),
          // Interface names are untrusted keys, including names on Object.prototype.
          ...(network
            ? {
                ipv4ByInterface: Object.assign(
                  Object.create(null) as Record<string, PodIPv4Address[]>,
                  Object.fromEntries(observed),
                ),
              }
            : {}),
        },
      },
    ];
  });
}
