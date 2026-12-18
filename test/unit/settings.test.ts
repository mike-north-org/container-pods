import { describe, expect, it } from 'vitest';
import { isSettingRequest, isSettingResult, isSettings } from '../../src/index.js';
import type { ApplyRequest, ApplyResult } from '../../src/index.js';

describe('settings', () => {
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

  it('represents independent requests and outcomes', () => {
    const request: ApplyRequest = {
      cpuWeight: { action: 'set', value: 100 },
      nice: { action: 'clear' },
    };
    const result: ApplyResult = {
      cpuWeight: { status: 'enforced' },
      nice: { status: 'failed', error: 'unavailable' },
    };
    expect(Object.values(request).every(isSettingRequest)).toBe(true);
    expect(Object.values(result).every(isSettingResult)).toBe(true);
  });
});
