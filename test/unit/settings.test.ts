import { describe, expect, it } from 'vitest';
import * as api from '../../src/index.js';
import {
  parseSettings,
  parseApplyRequest,
  parseApplyResult,
  isApplyResultForRequest,
  outcomeOf,
} from '../../src/index.js';

describe('settings data', () => {
  it('exposes parsers rather than raw-object type guards', () => {
    for (const key of ['isSettings', 'isSettingRequest', 'isApplyRequest', 'isSettingResult']) {
      expect(Object.hasOwn(api, key)).toBe(false);
    }
    const input = Object.defineProperty({}, 'nice', { value: 'invalid' });
    const parsed = parseSettings(input);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('parse failed');
    expect(parsed.value.nice).toBeUndefined();
    const hidden = Object.defineProperty({}, 'nice', {
      get() {
        throw new Error('hidden');
      },
    });
    const request = parseApplyRequest(hidden);
    expect(request.ok).toBe(true);
    if (!request.ok) throw new Error('parse failed');
    expect(request.value.nice).toBeUndefined();
  });
  it('rejects prototype-stripped WebAssembly objects as records', () => {
    const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    const objects = [
      module,
      new WebAssembly.Instance(module),
      new WebAssembly.Memory({ initial: 1 }),
      new WebAssembly.Table({ initial: 1, element: 'anyfunc' }),
      new WebAssembly.Global({ value: 'i32' }, 0),
    ];
    for (const object of objects) {
      Object.setPrototypeOf(object, null);
      Object.defineProperty(object, 'action', { value: 'clear', enumerable: true });
      expect(parseApplyRequest({ nice: object }).ok).toBe(false);
      expect(parseSettings(object).ok).toBe(false);
    }
  });
  it('rejects exotic records at every boundary', () => {
    const exotic: object[] = [
      new Date(),
      new Map(),
      new Set(),
      new WeakMap(),
      new WeakSet(),
      /x/,
      new Uint8Array(1),
      new ArrayBuffer(1),
      new SharedArrayBuffer(1),
      new DataView(new ArrayBuffer(1)),
      Promise.resolve(),
      Object(1) as object,
    ];
    for (const item of exotic) {
      Object.setPrototypeOf(item, null);
      expect(parseSettings(item).ok).toBe(false);
      expect(parseApplyRequest({ extensions: item }).ok).toBe(false);
      expect(parseApplyResult({ nice: item }).ok).toBe(false);
    }
    const date = new Date();
    Object.setPrototypeOf(date, null);
    Object.defineProperty(date, 'action', { value: 'clear', enumerable: true });
    expect(parseSettings(date).ok).toBe(false);
    expect(parseApplyRequest(date).ok).toBe(false);
    expect(parseApplyResult(date).ok).toBe(false);
    expect(parseApplyRequest({ extensions: date }).ok).toBe(false);
    expect(parseApplyRequest({ nice: date }).ok).toBe(false);
  });
  it('ignores non-enumerable properties in every record', () => {
    const input = Object.defineProperty({}, 'nice', { value: 2 });
    const parsed = parseSettings(input);
    if (!parsed.ok) throw new Error('parse failed');
    expect(Object.keys(parsed.value)).toEqual([]);
    expect(JSON.stringify(parsed.value)).toBe(JSON.stringify(input));
    expect(
      parseApplyRequest({ nice: Object.defineProperty({}, 'action', { value: 'clear' }) }).ok,
    ).toBe(false);
  });
  it('rejects clones and proxies at parsed identity boundaries', () => {
    const req = parseApplyRequest({});
    const res = parseApplyResult({});
    if (!req.ok || !res.ok) throw new Error('parse failed');
    const proxy = new Proxy(res.value, {
      getOwnPropertyDescriptor() {
        throw new Error('trap');
      },
      ownKeys() {
        throw new Error('trap');
      },
    });
    expect(() => isApplyResultForRequest(res.value, { ...req.value })).toThrow(TypeError);
    expect(() => isApplyResultForRequest(proxy, req.value)).toThrow(TypeError);
    expect(() => outcomeOf(proxy, 'nice')).toThrow(TypeError);
    expect(() => outcomeOf({ ...res.value }, 'nice')).toThrow(TypeError);
  });
  it('excludes inherited settings from parsed data', () => {
    Object.defineProperty(Object.prototype, 'memoryMax', { configurable: true, value: 'bad' });
    let parsed: ReturnType<typeof parseSettings>;
    try {
      parsed = parseSettings({});
    } finally {
      delete (Object.prototype as Record<string, unknown>).memoryMax;
    }
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('parse failed');
    expect(parsed.value.memoryMax).toBeUndefined();
  });
  it('rejects missing and extra built-in outcomes', () => {
    const req = parseApplyRequest({ nice: { action: 'clear' } });
    const missing = parseApplyResult({});
    const extra = parseApplyResult({
      nice: { status: 'enforced' },
      cpuWeight: { status: 'enforced' },
    });
    if (!req.ok || !missing.ok || !extra.ok) throw new Error('parse failed');
    expect(isApplyResultForRequest(missing.value, req.value)).toBe(false);
    expect(isApplyResultForRequest(extra.value, req.value)).toBe(false);
  });
  it('enforces numeric domains and request and result shapes', () => {
    for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]) {
      expect(parseSettings({ cpuWeight: value }).ok).toBe(false);
      expect(parseSettings({ memoryMax: value }).ok).toBe(false);
      expect(parseApplyRequest({ memoryMax: { action: 'set', value } }).ok).toBe(false);
    }
    expect(parseSettings({ nice: -1, cpuWeight: 0 }).ok).toBe(true);
    expect(parseSettings({ nice: 0.5 }).ok).toBe(false);
    expect(parseApplyRequest({ nice: { action: 'set' } }).ok).toBe(false);
    expect(parseApplyRequest({ nice: { action: 'clear', value: undefined } }).ok).toBe(false);
    expect(parseApplyRequest({ extensions: { custom: undefined } }).ok).toBe(false);
    expect(parseApplyResult({ nice: { status: 'failed' } }).ok).toBe(false);
    expect(parseApplyResult({ nice: { status: 'unsupported', reason: 'x' } }).ok).toBe(true);
    expect(
      parseApplyRequest(JSON.parse('{"extensions":{"__proto__":{"action":"clear"}}}')).ok,
    ).toBe(false);
    const array: unknown[] = [];
    Object.setPrototypeOf(array, null);
    expect(parseSettings(array).ok).toBe(false);
  });
  it('rejects non-scalar extensions including disguised and deeply nested objects', () => {
    const values: unknown[] = [
      Object.setPrototypeOf(new Date(), null),
      Object.setPrototypeOf(new Map(), null),
      Object.setPrototypeOf(new Uint8Array(2), null),
      { nested: {} },
      [],
      Infinity,
    ];
    for (const value of values) {
      expect(parseSettings({ custom: value }).ok).toBe(false);
      expect(parseApplyRequest({ extensions: { custom: { action: 'set', value } } }).ok).toBe(
        false,
      );
    }
  });
  it('copies, freezes and isolates settings and extension requests', () => {
    const input = { extensions: { nice: { action: 'set', value: 'a' } } };
    const parsed = parseApplyRequest(input);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('parse failed');
    input.extensions.nice.value = 'b';
    expect(
      parsed.value.extensions?.nice?.action === 'set' && parsed.value.extensions.nice.value,
    ).toBe('a');
    expect(Object.getPrototypeOf(parsed.value.extensions)).toBe(null);
    expect(Object.isFrozen(parsed.value.extensions?.nice)).toBe(true);
    expect(parseSettings({ custom: null, nice: -1 }).ok).toBe(true);
    expect(parseSettings({ memoryMax: -1 }).ok).toBe(false);
  });
  it('never consults inherited descriptor fields or invokes accessors and proxies', () => {
    let calls = 0;
    const proxy = new Proxy(
      {},
      {
        ownKeys() {
          calls++;
          throw new Error('trap');
        },
      },
    );
    const getter = {
      get custom() {
        calls++;
        return 1;
      },
    };
    Object.defineProperty(Object.prototype, 'get', {
      configurable: true,
      get() {
        calls++;
        throw new Error('polluted');
      },
    });
    let checks: boolean[];
    try {
      checks = [
        parseSettings({ nice: 1 }).ok,
        parseSettings(getter).ok,
        parseApplyRequest(proxy).ok,
        parseApplyResult({ nice: { status: 'enforced' } }).ok,
      ];
    } finally {
      delete (Object.prototype as Record<string, unknown>).get;
    }
    expect(checks).toEqual([true, false, false, true]);
    expect(calls).toBe(0);
  });
  it('checks coverage and lookup on parsed results with independent extension names', () => {
    const req = parseApplyRequest({
      nice: { action: 'clear' },
      extensions: { nice: { action: 'set', value: 1 }, skip: { action: 'leave' } },
    });
    const result = parseApplyResult({
      nice: { status: 'enforced' },
      extensions: { nice: { status: 'failed', error: 'x' } },
    });
    const wrong = parseApplyResult({
      nice: { status: 'enforced' },
      extensions: { wrong: { status: 'enforced' } },
    });
    if (!req.ok || !result.ok || !wrong.ok) throw new Error('parse failed');
    expect(isApplyResultForRequest(result.value, req.value)).toBe(true);
    expect(isApplyResultForRequest(wrong.value, req.value)).toBe(false);
    expect(outcomeOf(result.value, 'nice')?.status).toBe('enforced');
    expect(outcomeOf(result.value, 'toString')).toBeUndefined();
  });
});
