import { describe, expect, it } from 'vitest';
import {
  parseSettings,
  parseApplyRequest,
  parseApplyResult,
  isApplyResultForRequest,
  outcomeOf,
} from '../../src/index.js';

describe('settings data', () => {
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
