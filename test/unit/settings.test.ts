import { describe, expect, it } from 'vitest';
import {
  isApplyRequest,
  isApplyResultForRequest,
  isSettingRequest,
  isSettingResult,
  isSettings,
  outcomeOf,
  parseSettings,
  parseApplyRequest,
} from '../../src/index.js';
import type { ApplyRequest, ApplyResult } from '../../src/index.js';

describe('settings', () => {
  it('parses detached deeply frozen data for settings and requests', () => {
    const nested = { inner: { count: 1 } };
    const settings = parseSettings({ custom: nested });
    const request = parseApplyRequest({ custom: { action: 'set', value: nested } });
    expect(settings.ok).toBe(true);
    expect(request.ok).toBe(true);
    if (!settings.ok || !request.ok) throw new Error('expected parsed data');
    nested.inner.count = 2;
    const copy = settings.value.custom as typeof nested;
    const action = request.value.custom;
    expect(copy.inner.count).toBe(1);
    expect(action?.action === 'set' && (action.value as typeof nested).inner.count).toBe(1);
    expect(Object.getPrototypeOf(settings.value)).toBe(null);
    expect(Object.getPrototypeOf(copy.inner)).toBe(null);
    expect(Object.isFrozen(copy.inner)).toBe(true);
    expect(Object.isFrozen(request.value)).toBe(true);
    expect(Object.isFrozen(action)).toBe(true);
  });

  it('rejects proxies and accessors without invoking traps or getters', () => {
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
    const accessor = {
      get nested() {
        calls++;
        throw new Error('getter');
      },
    };
    expect(parseSettings({ custom: proxy }).ok).toBe(false);
    expect(parseApplyRequest({ custom: { action: 'set', value: accessor } }).ok).toBe(false);
    expect(calls).toBe(0);
  });

  it('copies arrays and preserves cyclic data without retaining input references', () => {
    const list: unknown[] = [{ n: 1 }];
    list.push(list);
    const parsed = parseSettings({ custom: list });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('expected parsed data');
    const copy = parsed.value.custom as unknown[];
    expect(copy[1]).toBe(copy);
    expect(copy[0]).not.toBe(list[0]);
    expect(Object.getPrototypeOf(copy)).toBe(null);
    expect(Object.isFrozen(copy)).toBe(true);
  });
  it('validates known concrete values while allowing extensions', () => {
    expect(isSettings({ cpuWeight: 100, memoryMax: 1024, nice: -2, custom: 'value' })).toBe(true);
    expect(isSettings({})).toBe(true);
    expect(isSettings({ cpuWeight: 'high' })).toBe(false);
    expect(isSettings({ memoryMax: Infinity })).toBe(false);
    expect(isSettings(null)).toBe(false);
  });

  it('validates each request action', () => {
    for (const request of [{ action: 'set', value: 0 }, { action: 'clear' }, { action: 'leave' }]) {
      expect(isSettingRequest(request)).toBe(true);
    }
    expect(isSettingRequest({ action: 'set' })).toBe(false);
    expect(isSettingRequest({ action: 'set', value: undefined })).toBe(false);
    expect(isSettingRequest({ action: 'clear', value: 1 })).toBe(false);
    expect(isSettingRequest({ action: 'other' })).toBe(false);
  });

  it('validates each result and its required explanation', () => {
    for (const result of [
      { status: 'enforced' },
      { status: 'configured-only', reason: 'pending' },
      { status: 'unsupported', reason: 'unavailable' },
      { status: 'failed', error: 'operation failed' },
    ])
      expect(isSettingResult(result)).toBe(true);
    expect(isSettingResult({ status: 'failed' })).toBe(false);
    expect(isSettingResult({ status: 'unsupported', reason: 1 })).toBe(false);
    expect(isSettingResult({ status: 'unknown' })).toBe(false);
  });

  it('requires exactly the outcomes requested', () => {
    const request: ApplyRequest = {
      cpuWeight: { action: 'set', value: 100 },
      nice: { action: 'clear' },
      other: { action: 'leave' },
    };
    const result: ApplyResult = {
      cpuWeight: { status: 'enforced' },
      nice: { status: 'failed', error: 'unavailable' },
    };
    expect(isApplyResultForRequest(result, request)).toBe(true);
    expect(isApplyResultForRequest({ cpuWeight: result.cpuWeight }, request)).toBe(false);
    expect(isApplyResultForRequest({ ...result, other: { status: 'enforced' } }, request)).toBe(
      false,
    );
    expect(isApplyResultForRequest({ ...result, extra: { status: 'enforced' } }, request)).toBe(
      false,
    );
    expect(isApplyResultForRequest({ ...result, nice: { status: 'failed' } }, request)).toBe(false);
  });

  it('accepts only safe numeric domains for built-ins', () => {
    for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
      expect(isSettings({ memoryMax: value })).toBe(false);
      expect(isSettings({ cpuWeight: value })).toBe(false);
    }
    expect(isSettings({ nice: -1 })).toBe(true);
    expect(isSettings({ nice: 0.5 })).toBe(false);
    expect(isSettings({ nice: Number.MIN_SAFE_INTEGER - 1 })).toBe(false);
  });

  it('validates records and own required fields', () => {
    expect(isSettings(new Map())).toBe(false);
    expect(isSettings(JSON.parse('{"__proto__": 1}'))).toBe(false);
    expect(isSettings({ constructor: 1 })).toBe(false);
    expect(isSettings({ prototype: 1 })).toBe(false);
    expect(isSettings(Object.create(null))).toBe(true);
    expect(isSettingRequest(Object.create({ action: 'clear' }))).toBe(false);
    expect(isSettingResult(Object.create({ status: 'failed', error: 'x' }))).toBe(false);
    expect(isSettingRequest({ action: 'set', value: undefined })).toBe(false);
  });

  it('validates complete requests including extension values', () => {
    expect(isApplyRequest({ memoryMax: { action: 'set', value: 'text' } })).toBe(false);
    expect(isApplyRequest({ cpuWeight: { action: 'set', value: -1 } })).toBe(false);
    expect(
      isApplyRequest({ custom: { action: 'set', value: 'text' }, nice: { action: 'clear' } }),
    ).toBe(true);
    expect(isApplyRequest({ custom: { action: 'set' } })).toBe(false);
    expect(isApplyRequest(JSON.parse('{"__proto__":{"action":"clear"}}'))).toBe(false);
  });

  it('rejects arrays and accessors without invoking them', () => {
    const array: unknown[] = [];
    Object.setPrototypeOf(array, null);
    expect(isSettings(array)).toBe(false);
    Object.defineProperty(array, 'action', { value: 'clear' });
    Object.defineProperty(array, 'status', { value: 'enforced' });
    expect(isSettingRequest(array)).toBe(false);
    expect(isSettingResult(array)).toBe(false);
    let calls = 0;
    const getter = () => {
      calls++;
      return 'set';
    };
    expect(
      isSettings({
        get custom() {
          return getter();
        },
      }),
    ).toBe(false);
    expect(
      isSettingRequest({
        get action() {
          return getter();
        },
      }),
    ).toBe(false);
    expect(
      isSettingResult({
        get status() {
          return getter();
        },
      }),
    ).toBe(false);
    expect(
      isApplyRequest({
        memoryMax: {
          get action() {
            return getter();
          },
          value: 'bad',
        },
      }),
    ).toBe(false);
    expect(
      isApplyResultForRequest(
        {},
        {
          custom: {
            get action() {
              return getter() as 'leave';
            },
          },
        },
      ),
    ).toBe(false);
    expect(calls).toBe(0);
  });

  it('uses own keys for coverage and lookups', () => {
    expect(isApplyRequest({ custom: undefined })).toBe(false);
    expect(
      isApplyResultForRequest({ wrong: { status: 'enforced' } }, { right: { action: 'clear' } }),
    ).toBe(false);
    expect(outcomeOf({}, 'toString')).toBeUndefined();
    Object.defineProperty(Object.prototype, 'memoryMax', { configurable: true, value: 'bad' });
    try {
      expect(isSettings({})).toBe(false);
    } finally {
      delete (Object.prototype as Record<string, unknown>).memoryMax;
    }
  });
});
