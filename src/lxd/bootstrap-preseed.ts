/** Validate a bounded, single-member preseed before it can reach a host. */
import { isAlias, isMap, isScalar, parseAllDocuments, visit } from 'yaml';
import { parseNodeProfile, type ParsedNodeProfile } from '../node-profile.js';

/** The original bytes and detached resource subset used for read-back. */
export interface BootstrapPreseed {
  readonly bytes: Uint8Array;
  readonly config: Readonly<Record<string, string>>;
  readonly storagePools: NonNullable<ParsedNodeProfile['storagePools']>;
  readonly networks: NonNullable<ParsedNodeProfile['networks']>;
  readonly profiles: NonNullable<ParsedNodeProfile['profiles']>;
  readonly projects: NonNullable<ParsedNodeProfile['projects']>;
}

/** Parse the supported subset without accepting YAML aliases or duplicate keys. */
export function parseBootstrapPreseed(input: string | Uint8Array): BootstrapPreseed {
  const bytes =
    typeof input === 'string' ? new TextEncoder().encode(input) : Uint8Array.from(input);
  if (bytes.length > 1_048_576) throw new TypeError('Preseed is too large');
  let value: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const documents = parseAllDocuments(text, { uniqueKeys: true, strict: true });
    if (documents.length !== 1 || documents[0]?.errors.length || documents[0]?.warnings.length)
      throw new TypeError('Invalid YAML');
    const document = documents[0];
    if (document === undefined) throw new TypeError('Missing document');
    visit(document, (_key, node) => {
      if (isAlias(node)) throw new TypeError('Aliases are not supported');
      if (isMap(node)) {
        for (const pair of node.items) {
          if (
            !isScalar(pair.key) ||
            typeof pair.key.value !== 'string' ||
            ['__proto__', 'constructor', 'prototype', '<<'].includes(pair.key.value)
          )
            throw new TypeError('Invalid mapping key');
        }
      }
    });
    value = document.toJS({ maxAliasCount: 0 });
  } catch {
    throw new TypeError('Invalid preseed');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError('Expected preseed mapping');
  const data = value as Record<string, unknown>;
  if (
    Object.keys(data).some(
      (key) => !['config', 'storage_pools', 'networks', 'profiles', 'projects'].includes(key),
    )
  )
    throw new TypeError('Unsupported preseed section');
  if (!Array.isArray(data.storage_pools) || data.storage_pools.length === 0)
    throw new TypeError('A storage pool is required');
  const resources = (input: unknown, profiles = false): unknown[] => {
    if (!Array.isArray(input)) throw new TypeError('Expected resource array');
    return input.map((entry: unknown) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
        throw new TypeError('Invalid resource');
      const item = entry as Record<string, unknown>;
      return {
        ...item,
        config: Object.hasOwn(item, 'config') ? item.config : {},
        ...(profiles ? { devices: Object.hasOwn(item, 'devices') ? item.devices : {} } : {}),
      };
    });
  };
  const parsed = parseNodeProfile({
    storagePools: resources(data.storage_pools),
    networks: resources(Object.hasOwn(data, 'networks') ? data.networks : []),
    profiles: resources(Object.hasOwn(data, 'profiles') ? data.profiles : [], true),
    projects: resources(Object.hasOwn(data, 'projects') ? data.projects : []),
  });
  if (!parsed.ok || parsed.value.storagePools === undefined)
    throw new TypeError('Invalid resources');
  const server: unknown = Object.hasOwn(data, 'config') ? data.config : {};
  if (typeof server !== 'object' || server === null || Array.isArray(server))
    throw new TypeError('Invalid server configuration');
  const config: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, entry] of Object.entries(server)) {
    // User keys are returned literally; other keys can be hidden or elided as defaults.
    if (!key.startsWith('user.') || key.length <= 5 || typeof entry !== 'string' || !entry)
      throw new TypeError('Unverifiable server configuration');
    config[key] = entry;
  }
  const networks = parsed.value.networks ?? [];
  for (const network of networks) {
    if (
      network.type === 'bridge' &&
      ['ipv4.address', 'ipv6.address'].some((key) => network.config[key] === 'auto')
    )
      throw new TypeError('Generated network address is not verifiable');
  }
  return {
    bytes,
    config: Object.freeze(config),
    storagePools: parsed.value.storagePools,
    networks,
    profiles: parsed.value.profiles ?? [],
    projects: parsed.value.projects ?? [],
  };
}
