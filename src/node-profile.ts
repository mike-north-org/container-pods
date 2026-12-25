/** Immutable descriptions of the LXD resources a caller wants prepared. */
import { types } from 'node:util';
import type { ParseResult } from './settings.js';

/** LXD configuration is expressed as string-valued keys. @public */
export type NodeConfig = Readonly<Record<string, string>>;
/** A project and its requested configuration. @public */
export interface NodeProject {
  /** Resource name in its provider namespace. */
  readonly name: string;
  /** Requested provider configuration. */
  readonly config: NodeConfig;
}
/** A storage pool and its requested driver and configuration. @public */
export interface NodeStoragePool extends NodeProject {
  /** Provider storage driver. */
  readonly driver: string;
}
/** A network and its requested type and configuration. @public */
export interface NodeNetwork extends NodeProject {
  /** Provider network type. */
  readonly type: string;
}
/** An LXD profile and its requested configuration and devices. @public */
export interface NodeLxdProfile extends NodeProject {
  /** Requested device configuration keyed by device name. */
  readonly devices: Readonly<Record<string, NodeConfig>>;
}
/** Only listed resources are candidates for preparation. @public */
export interface NodeProfile {
  /** Projects selected for preparation. */
  readonly projects?: readonly NodeProject[];
  /** Storage pools selected for preparation. */
  readonly storagePools?: readonly NodeStoragePool[];
  /** Networks selected for preparation. */
  readonly networks?: readonly NodeNetwork[];
  /** LXD profiles selected for preparation. */
  readonly profiles?: readonly NodeLxdProfile[];
}
declare const profileBrand: unique symbol;
/** Parser-owned, detached profile accepted by preparation. @public */
export type ParsedNodeProfile = NodeProfile & { readonly [profileBrand]: true };
const owned = new WeakSet<object>();

/** Establish parser ownership without trusting a structural type assertion. */
export function isParsedNodeProfile(value: unknown): value is ParsedNodeProfile {
  return typeof value === 'object' && value !== null && owned.has(value);
}

/** Snapshot ordinary own enumerable data without evaluating accessors. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || Array.isArray(value))
    throw new TypeError('Expected a plain record');
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype)
    throw new TypeError('Expected a plain record');
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable) continue;
    if (
      typeof key !== 'string' ||
      ['__proto__', 'prototype', 'constructor'].includes(key) ||
      !Object.hasOwn(descriptor, 'value')
    )
      throw new TypeError('Invalid record property');
    result[key] = descriptor.value as unknown;
  }
  return result;
}

/** Resource names cannot escape their API path or select a remote. */
function name(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length > 63 ||
    !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(value)
  )
    throw new TypeError('Invalid resource name');
  return value;
}

function config(value: unknown): NodeConfig {
  const source = record(value);
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, entry] of Object.entries(source)) {
    if (!key || typeof entry !== 'string') throw new TypeError('Invalid configuration');
    result[key] = entry;
  }
  return Object.freeze(result);
}

/** Parse an untrusted profile into detached, immutable data. @public */
export function parseNodeProfile(value: unknown): ParseResult<ParsedNodeProfile> {
  try {
    const input = record(value);
    const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [kind, entries] of Object.entries(input)) {
      if (!['projects', 'storagePools', 'networks', 'profiles'].includes(kind))
        throw new TypeError(`Unknown key: ${kind}`);
      if (!Array.isArray(entries) || types.isProxy(entries))
        throw new TypeError('Expected resource array');
      for (const key of Reflect.ownKeys(entries)) {
        const descriptor = Object.getOwnPropertyDescriptor(entries, key);
        if (!descriptor?.enumerable) continue;
        if (
          typeof key !== 'string' ||
          !/^(0|[1-9][0-9]*)$/.test(key) ||
          Number(key) >= entries.length ||
          !Object.hasOwn(descriptor, 'value')
        )
          throw new TypeError('Invalid resource array property');
      }
      const names = new Set<string>();
      const parsed: unknown[] = [];
      for (let index = 0; index < entries.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(entries, String(index));
        if (!descriptor || !Object.hasOwn(descriptor, 'value'))
          throw new TypeError('Invalid resource array');
        const item = record(descriptor.value as unknown);
        const allowed =
          kind === 'storagePools'
            ? ['name', 'config', 'driver']
            : kind === 'networks'
              ? ['name', 'config', 'type']
              : kind === 'profiles'
                ? ['name', 'config', 'devices']
                : ['name', 'config'];
        if (Object.keys(item).some((key) => !allowed.includes(key)))
          throw new TypeError('Unknown resource key');
        const resourceName = name(item.name);
        if (names.has(resourceName)) throw new TypeError('Duplicate resource name');
        names.add(resourceName);
        const result: Record<string, unknown> = { name: resourceName, config: config(item.config) };
        if (kind === 'storagePools' || kind === 'networks') {
          const key = kind === 'storagePools' ? 'driver' : 'type';
          result[key] = name(item[key]);
        }
        if (kind === 'profiles') {
          const devices = record(item.devices);
          const copy: Record<string, NodeConfig> = Object.create(null) as Record<
            string,
            NodeConfig
          >;
          for (const [key, device] of Object.entries(devices)) copy[name(key)] = config(device);
          result.devices = Object.freeze(copy);
        }
        parsed.push(Object.freeze(result));
      }
      output[kind] = Object.freeze(parsed);
    }
    const result = Object.freeze(output) as unknown as ParsedNodeProfile;
    owned.add(result);
    return { ok: true, value: result };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Invalid profile' };
  }
}
