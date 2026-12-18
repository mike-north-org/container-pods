/** Concrete values understood by a driver. Additional settings are driver-defined. */
export interface Settings {
  readonly cpuWeight?: number;
  readonly memoryMax?: number;
  readonly nice?: number;
  readonly [name: string]: unknown;
}

export type SettingRequest<T = unknown> =
  | { readonly action: 'set'; readonly value: T }
  | { readonly action: 'clear' }
  | { readonly action: 'leave' };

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
/** Each entry reports the outcome for that setting independently. */
export type ApplyResult = Readonly<Record<string, SettingResult>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate the known value types without imposing driver-specific ranges. */
export function isSettings(value: unknown): value is Settings {
  return (
    isRecord(value) &&
    ['cpuWeight', 'memoryMax', 'nice'].every(
      (key) => !(key in value) || (typeof value[key] === 'number' && Number.isFinite(value[key])),
    )
  );
}

export function isSettingRequest(value: unknown): value is SettingRequest {
  if (!isRecord(value)) return false;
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

export function isSettingResult(value: unknown): value is SettingResult {
  if (!isRecord(value)) return false;
  switch (value.status) {
    case 'enforced':
      return true;
    case 'configured-only':
    case 'unsupported':
      return typeof value.reason === 'string';
    case 'failed':
      return typeof value.error === 'string';
    default:
      return false;
  }
}
