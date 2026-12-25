/** Settings contracts and parsers for independent changes and outcomes. */
import { types } from 'node:util';

/** A concrete extension value; numeric values must be finite. @public */
export type JsonScalar = string | number | boolean | null;
/** Concrete settings; additional names represent scalar driver-defined values. @public */
export interface Settings {
  /** Relative CPU weight as a non-negative safe integer. */
  readonly cpuWeight?: number;
  /** Memory limit in bytes as a non-negative safe integer. */
  readonly memoryMax?: number;
  /** Signed safe integer nice value. Provider ranges are driver responsibilities. */
  readonly nice?: number;
  /** Additional scalar settings understood by the selected driver. */
  readonly [name: string]: JsonScalar | undefined;
}
/** Set carries a defined value; clear and leave carry none. @public */
export type SettingRequest<T = unknown> =
  | {
      /** Apply the supplied value. */
      readonly action: 'set';
      /** Concrete value to apply. */
      // eslint-disable-next-line @typescript-eslint/no-generated-empty-object-type
      readonly value: T & (NonNullable<unknown> | null);
    }
  | {
      /** Remove the configured value. */
      readonly action: 'clear';
      /** Clear carries no value. */
      readonly value?: never;
    }
  | {
      /** Keep the current value unchanged. */
      readonly action: 'leave';
      /** Leave carries no value. */
      readonly value?: never;
    };
/** Outcome of an independent change. A conflict means the observed version changed before the write. @public */
export type SettingResult =
  | {
      /** The requested value was observed in effect. */
      readonly status: 'enforced';
    }
  | {
      /** Configuration was written without confirmed enforcement. */
      readonly status: 'configured-only';
      /** Why enforcement could not be observed. */
      readonly reason: string;
      /** Untrusted provider output, possibly including configuration. */ readonly providerDiagnostic?: string;
    }
  | {
      /** The provider does not support the requested change. */
      readonly status: 'unsupported';
      /** Why the requested change is unsupported. */ readonly reason: string;
    }
  | {
      /** The observed version changed before the write. */
      readonly status: 'conflict';
      /** Why the observed version could not be used. */ readonly reason: string;
    }
  | {
      /** The change or its observation failed. */
      readonly status: 'failed';
      /** Description of the failed observation or write. */
      readonly error: string;
      /** Untrusted provider output, possibly including configuration. */ readonly providerDiagnostic?: string;
    };
/** Built-ins and driver extensions occupy separate namespaces. @public */
export interface ApplyRequest {
  /** Requested CPU weight action. */
  readonly cpuWeight?: SettingRequest<number>;
  /** Requested memory limit action in bytes. */
  readonly memoryMax?: SettingRequest<number>;
  /** Requested process nice action. */
  readonly nice?: SettingRequest<number>;
  /** Requested driver-specific setting actions. */
  readonly extensions?: Readonly<Record<string, SettingRequest<JsonScalar> | undefined>>;
}
/** Outcomes exist only for requested set and clear actions. @public */
export interface ApplyResult {
  /** Outcome of the requested CPU weight change. */
  readonly cpuWeight?: SettingResult;
  /** Outcome of the requested memory limit change. */
  readonly memoryMax?: SettingResult;
  /** Outcome of the requested nice change. */
  readonly nice?: SettingResult;
  /** Outcomes of requested driver-specific changes. */
  readonly extensions?: Readonly<Record<string, SettingResult | undefined>>;
}
declare const requestBrand: unique symbol;
declare const resultBrand: unique symbol;
/** Detached, frozen request returned by the parser. @public */
export type ParsedApplyRequest = ApplyRequest & { readonly [requestBrand]: true };
/** Detached, frozen result returned by the parser. @public */
export type ParsedApplyResult = ApplyResult & { readonly [resultBrand]: true };
/** Parser success or a description of the rejected data. @public */
export type ParseResult<T> =
  | {
      /** The input was accepted. */
      readonly ok: true;
      /** Detached value accepted by the parser. */
      readonly value: T;
    }
  | {
      /** The input was rejected. */
      readonly ok: false;
      /** Description of the rejected input. */
      readonly error: string;
    };

/** Identity establishes that helpers only inspect parser-owned immutable records. */
const parsedRequests = new WeakSet<object>();
const parsedResults = new WeakSet<object>();
const parsedSettings = new WeakSet<object>();

/** Identify parser-owned settings without inspecting caller-controlled properties. */
export function isParsedSettings(value: unknown): value is Settings {
  return typeof value === 'object' && value !== null && parsedSettings.has(value);
}

/** Snapshot own data properties without invoking getters or proxy traps. */
function snapshot(value: unknown): Map<string, unknown> | undefined {
  if (
    typeof value !== 'object' ||
    value === null ||
    types.isProxy(value) ||
    Array.isArray(value) ||
    types.isDate(value) ||
    types.isMap(value) ||
    types.isSet(value) ||
    types.isWeakMap(value) ||
    types.isWeakSet(value) ||
    types.isRegExp(value) ||
    types.isTypedArray(value) ||
    types.isArrayBuffer(value) ||
    types.isSharedArrayBuffer(value) ||
    types.isDataView(value) ||
    types.isPromise(value) ||
    types.isBoxedPrimitive(value) ||
    types.isNativeError(value) ||
    types.isArgumentsObject(value) ||
    types.isGeneratorObject(value) ||
    types.isModuleNamespaceObject(value) ||
    types.isMapIterator(value) ||
    types.isSetIterator(value) ||
    types.isKeyObject(value) ||
    types.isCryptoKey(value) ||
    types.isExternal(value)
  )
    return undefined;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) return undefined;
  const map = new Map<string, unknown>();
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) return undefined;
    if (!descriptor.enumerable) continue;
    if (
      typeof key !== 'string' ||
      ['__proto__', 'constructor', 'prototype'].includes(key) ||
      !Object.hasOwn(descriptor, 'value')
    )
      return undefined;
    map.set(key, descriptor.value as unknown);
  }
  return map;
}
/** Build a detached frozen record using descriptors immune to inherited fields. */
function frozen(entries: Map<string, unknown>, hiddenKey?: string): object {
  const copy: object = Object.create(null) as object;
  for (const [key, value] of entries) {
    const descriptor: PropertyDescriptor = Object.create(null) as PropertyDescriptor;
    descriptor.value = value;
    descriptor.enumerable = key !== hiddenKey;
    Object.defineProperty(copy, key, descriptor);
  }
  return Object.freeze(copy);
}
/** Recognize the finite scalar domain shared by extensions. */
function scalar(value: unknown): value is JsonScalar {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}
/** Built-in domains exclude provider-specific limits. */
function builtIn(key: string, value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && (key === 'nice' || value >= 0);
}
/** Recognize the three reserved built-in names. */
function known(key: string): boolean {
  return key === 'nice' || key === 'memoryMax' || key === 'cpuWeight';
}
/** Validate a single action, without interpreting its value. */
function requestEntry(value: unknown, check: (value: unknown) => boolean): object | undefined {
  const entry = snapshot(value);
  if (!entry) return undefined;
  const action = entry.get('action');
  if (
    action === 'set'
      ? !entry.has('value') || !check(entry.get('value'))
      : (action !== 'clear' && action !== 'leave') || entry.has('value')
  )
    return undefined;
  if ([...entry.keys()].some((key) => key !== 'action' && key !== 'value')) return undefined;
  return frozen(entry);
}
/** Validate and detach a single outcome. */
function resultEntry(value: unknown, privateDiagnostics: boolean): object | undefined {
  const entry = snapshot(value);
  if (!entry) return undefined;
  const status = entry.get('status');
  const field =
    status === 'failed'
      ? 'error'
      : status === 'unsupported' || status === 'configured-only' || status === 'conflict'
        ? 'reason'
        : undefined;
  if (status !== 'enforced' && !field) return undefined;
  if (field && typeof entry.get(field) !== 'string') return undefined;
  const diagnostic = entry.get('providerDiagnostic');
  if (
    entry.has('providerDiagnostic') &&
    ((status !== 'failed' && status !== 'configured-only') || typeof diagnostic !== 'string')
  )
    return undefined;
  if (
    [...entry.keys()].some(
      (key) => key !== 'status' && key !== field && key !== 'providerDiagnostic',
    )
  )
    return undefined;
  return frozen(entry, privateDiagnostics ? 'providerDiagnostic' : undefined);
}
/**
 * Parse concrete settings; drivers must act on the returned copy.
 * Records must have Object.prototype or null as prototype. Only enumerable own
 * data properties are read; enumerable accessors are rejected. Node-detectable exotic types
 * are rejected. Other native objects are read only for the enumerable data they expose.
 * @public
 */
export function parseSettings(value: unknown): ParseResult<Settings> {
  const entries = snapshot(value);
  if (
    !entries ||
    [...entries].some(([key, item]) => (known(key) ? !builtIn(key, item) : !scalar(item)))
  )
    return { ok: false, error: 'invalid settings record or value' };
  const result = frozen(entries) as Settings;
  parsedSettings.add(result);
  return { ok: true, value: result };
}
/** Parse the bounded request or result structure without recursively copying extensions. */
function parseApply(
  value: unknown,
  result: boolean,
  privateDiagnostics = false,
): ParseResult<object> {
  const entries = snapshot(value);
  if (!entries) return { ok: false, error: 'invalid apply record' };
  const output = new Map<string, unknown>();
  for (const [key, item] of entries) {
    if (key === 'extensions') {
      const extensions = snapshot(item);
      if (!extensions) return { ok: false, error: 'invalid extensions' };
      const copied = new Map<string, unknown>();
      for (const [name, extension] of extensions) {
        const parsed = result
          ? resultEntry(extension, privateDiagnostics)
          : requestEntry(extension, scalar);
        if (!parsed) return { ok: false, error: `invalid extension ${name}` };
        copied.set(name, parsed);
      }
      output.set(key, frozen(copied));
    } else {
      if (!known(key)) return { ok: false, error: `unknown setting ${key}` };
      const parsed = result
        ? resultEntry(item, privateDiagnostics)
        : requestEntry(item, (v) => builtIn(key, v));
      if (!parsed) return { ok: false, error: `invalid setting ${key}` };
      output.set(key, parsed);
    }
  }
  return { ok: true, value: frozen(output) };
}
/** Parse a frozen request under the same record rules as {@link parseSettings}. @public */
export function parseApplyRequest(value: unknown): ParseResult<ParsedApplyRequest> {
  const parsed = parseApply(value, false) as ParseResult<ParsedApplyRequest>;
  if (parsed.ok) parsedRequests.add(parsed.value);
  return parsed;
}
/** Parse a frozen result under the same record rules as {@link parseSettings}. @public */
export function parseApplyResult(value: unknown): ParseResult<ParsedApplyResult> {
  return parseDriverResult(value, false);
}
/** Preserve parser ownership while letting drivers keep diagnostics out of default logs. @internal */
export function parseDriverResult(
  value: unknown,
  privateDiagnostics: boolean,
): ParseResult<ParsedApplyResult> {
  const parsed = parseApply(value, true, privateDiagnostics) as ParseResult<ParsedApplyResult>;
  if (parsed.ok) parsedResults.add(parsed.value);
  return parsed;
}
/** Compare exact requested changes in each namespace. @public */
export function isApplyResultForRequest(
  result: ParsedApplyResult,
  request: ParsedApplyRequest,
): boolean {
  if (!parsedResults.has(result) || !parsedRequests.has(request))
    throw new TypeError('Expected parsed result and request');
  const matches = (
    requests: Readonly<Record<string, SettingRequest | undefined>>,
    results: Readonly<Record<string, SettingResult | undefined>>,
  ): boolean => {
    const expected = Object.keys(requests).filter((key) => requests[key]?.action !== 'leave');
    const actual = Object.keys(results);
    return (
      expected.length === actual.length && expected.every((key) => Object.hasOwn(results, key))
    );
  };
  const req = new Map(Object.entries(request).filter(([key]) => key !== 'extensions'));
  const res = new Map(Object.entries(result).filter(([key]) => key !== 'extensions'));
  return (
    matches(
      frozen(req) as Record<string, SettingRequest>,
      frozen(res) as Record<string, SettingResult>,
    ) && matches(request.extensions ?? {}, result.extensions ?? {})
  );
}
/** Read a built-in outcome from a parsed result; use its extensions map for extension outcomes. @public */
export function outcomeOf(result: ParsedApplyResult, key: string): SettingResult | undefined {
  if (!parsedResults.has(result)) throw new TypeError('Expected parsed result');
  if (!known(key)) return undefined;
  return Object.getOwnPropertyDescriptor(result, key)?.value as SettingResult | undefined;
}
