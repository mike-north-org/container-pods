/** Contracts for independent settings changes and their reported outcomes. */

/** Concrete values understood by a driver. Additional settings are driver-defined. */
export interface Settings {
  /** Relative CPU weight, expressed as a non-negative safe integer. */
  readonly cpuWeight?: number;
  /** Memory limit in bytes, expressed as a non-negative safe integer. */
  readonly memoryMax?: number;
  /** Process nice value, expressed as a signed safe integer. */
  readonly nice?: number;
  readonly [name: string]: unknown;
}

/** A requested change; set requires a defined value, while clear and leave carry none. */
export type SettingRequest<T = unknown> =
  // The non-nullish top type plus null excludes undefined even when T is unknown.
  // eslint-disable-next-line @typescript-eslint/no-generated-empty-object-type
  | { readonly action: 'set'; readonly value: T & (NonNullable<unknown> | null) }
  | { readonly action: 'clear'; readonly value?: never }
  | { readonly action: 'leave'; readonly value?: never };

/** Outcome of one setting change, including an explanation when it is not enforced. */
export type SettingResult =
  | { readonly status: 'enforced' }
  | { readonly status: 'configured-only'; readonly reason: string }
  | { readonly status: 'unsupported'; readonly reason: string }
  | { readonly status: 'failed'; readonly error: string };

/** Settings are applied independently; no atomicity is implied. */
export interface ApplyRequest {
  readonly cpuWeight?: SettingRequest<number>;
  readonly memoryMax?: SettingRequest<number>;
  readonly nice?: SettingRequest<number>;
  readonly [name: string]: SettingRequest;
}

/** Plain data with optional keys: one outcome per set or clear, none for leave. Use outcomeOf for own-key lookup. */
export type ApplyResult = Readonly<Record<string, SettingResult | undefined>>;

/** Only ordinary and null-prototype records are accepted at the boundary. */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Setting names must not collide with prototype-related object properties. */
function snapshot(value: unknown, names = false): Map<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Reflect.ownKeys(value);
  if (
    keys.some(
      (key) =>
        typeof key !== 'string' ||
        (names && ['__proto__', 'constructor', 'prototype'].includes(key)),
    )
  )
    return undefined;
  const entries = new Map<string, unknown>();
  for (const key of keys as string[]) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return undefined;
    entries.set(key, descriptor.value as unknown);
  }
  return entries;
}

/** Built-in domains are portable; provider-specific ranges belong to drivers. */
function validValue(key: string, value: unknown): boolean {
  if (key !== 'cpuWeight' && key !== 'memoryMax' && key !== 'nice') return true;
  return typeof value === 'number' && Number.isSafeInteger(value) && (key === 'nice' || value >= 0);
}

/** Validate built-in domains without imposing provider ranges; drivers report unsupported or failed values. */
export function isSettings(value: unknown): value is Settings {
  const entries = snapshot(value, true);
  if (!entries) return false;
  if (
    Object.getPrototypeOf(value) === Object.prototype &&
    ['cpuWeight', 'memoryMax', 'nice'].some(
      (key) => !entries.has(key) && Object.hasOwn(Object.prototype, key),
    )
  )
    return false;
  return [...entries].every(([key, entry]) => validValue(key, entry));
}

/** Validate a single action without interpreting driver-defined values. */
export function isSettingRequest(value: unknown): value is SettingRequest {
  const entries = snapshot(value);
  return entries !== undefined && validRequest(entries);
}

/** Validate a captured request without consulting the source object again. */
function validRequest(entries: Map<string, unknown>): boolean {
  switch (entries.get('action')) {
    case 'set':
      return entries.has('value') && entries.get('value') !== undefined;
    case 'clear':
    case 'leave':
      return !entries.has('value');
    default:
      return false;
  }
}

/** Validate all requested actions and built-in values; extensions remain driver-defined. */
export function isApplyRequest(value: unknown): value is ApplyRequest {
  return captureRequest(value) !== undefined;
}

/** Capture and validate changes once for both validation and coverage. */
function captureRequest(value: unknown): Map<string, Map<string, unknown>> | undefined {
  const entries = snapshot(value, true);
  if (!entries) return undefined;
  const requests = new Map<string, Map<string, unknown>>();
  for (const [key, entry] of entries) {
    const request = snapshot(entry);
    if (
      !request ||
      !validRequest(request) ||
      (request.get('action') === 'set' && !validValue(key, request.get('value')))
    )
      return undefined;
    requests.set(key, request);
  }
  return requests;
}

/** Validate a single outcome and its required own explanation. */
export function isSettingResult(value: unknown): value is SettingResult {
  const entries = snapshot(value);
  if (!entries) return false;
  switch (entries.get('status')) {
    case 'enforced':
      return true;
    case 'configured-only':
    case 'unsupported':
      return typeof entries.get('reason') === 'string';
    case 'failed':
      return typeof entries.get('error') === 'string';
    default:
      return false;
  }
}

/** Check that a result contains exactly one valid outcome for every requested change. */
export function isApplyResultForRequest(
  value: unknown,
  request: ApplyRequest,
): value is ApplyResult {
  const requests = captureRequest(request);
  const results = snapshot(value, true);
  if (!requests || !results) return false;
  const expected = [...requests].filter(([, entry]) => entry.get('action') !== 'leave');
  return (
    results.size === expected.length &&
    expected.every(([key]) => results.has(key) && isSettingResult(results.get(key)))
  );
}

/** Read an own data outcome, treating inherited and accessor properties as absent. */
export function outcomeOf(result: ApplyResult, key: string): SettingResult | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(result, key);
  return descriptor && Object.hasOwn(descriptor, 'value')
    ? (descriptor.value as SettingResult | undefined)
    : undefined;
}
