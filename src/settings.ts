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
  readonly [name: string]: SettingRequest | undefined;
}

/** One outcome per set or clear; omitted and leave entries have no outcome. */
export type ApplyResult = Readonly<Record<string, SettingResult | undefined>>;

/** Only ordinary and null-prototype records are accepted at the boundary. */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Setting names must not collide with prototype-related object properties. */
function settingKeys(value: Record<string, unknown>): string[] | undefined {
  const keys = Reflect.ownKeys(value);
  if (
    keys.some(
      (key) => typeof key !== 'string' || ['__proto__', 'constructor', 'prototype'].includes(key),
    )
  )
    return undefined;
  return keys as string[];
}

/** Built-in domains are portable; provider-specific ranges belong to drivers. */
function validValue(key: string, value: unknown): boolean {
  if (key !== 'cpuWeight' && key !== 'memoryMax' && key !== 'nice') return true;
  return typeof value === 'number' && Number.isSafeInteger(value) && (key === 'nice' || value >= 0);
}

/** Validate built-in domains without imposing provider ranges; drivers report unsupported or failed values. */
export function isSettings(value: unknown): value is Settings {
  if (!isRecord(value)) return false;
  const keys = settingKeys(value);
  return keys !== undefined && keys.every((key) => validValue(key, value[key]));
}

/** Validate a single action without interpreting driver-defined values. */
export function isSettingRequest(value: unknown): value is SettingRequest {
  if (!isRecord(value) || !Object.hasOwn(value, 'action')) return false;
  switch (value.action) {
    case 'set':
      return Object.hasOwn(value, 'value') && value.value !== undefined;
    case 'clear':
    case 'leave':
      return !Object.hasOwn(value, 'value');
    default:
      return false;
  }
}

/** Validate all requested actions and built-in values; extensions remain driver-defined. */
export function isApplyRequest(value: unknown): value is ApplyRequest {
  if (!isRecord(value)) return false;
  const keys = settingKeys(value);
  return (
    keys !== undefined &&
    keys.every((key) => {
      const request = value[key];
      return (
        isSettingRequest(request) && (request.action !== 'set' || validValue(key, request.value))
      );
    })
  );
}

/** Validate a single outcome and its required own explanation. */
export function isSettingResult(value: unknown): value is SettingResult {
  if (!isRecord(value) || !Object.hasOwn(value, 'status')) return false;
  switch (value.status) {
    case 'enforced':
      return true;
    case 'configured-only':
    case 'unsupported':
      return Object.hasOwn(value, 'reason') && typeof value.reason === 'string';
    case 'failed':
      return Object.hasOwn(value, 'error') && typeof value.error === 'string';
    default:
      return false;
  }
}

/** Check that a result contains exactly one valid outcome for every requested change. */
export function isApplyResultForRequest(
  value: unknown,
  request: ApplyRequest,
): value is ApplyResult {
  if (!isApplyRequest(request) || !isRecord(value)) return false;
  const keys = settingKeys(value);
  if (keys === undefined) return false;
  const expected = Object.getOwnPropertyNames(request).filter(
    (key) => request[key]?.action !== 'leave',
  );
  return (
    keys.length === expected.length &&
    expected.every((key) => Object.hasOwn(value, key) && isSettingResult(value[key]))
  );
}
