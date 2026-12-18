import { expect, it } from 'vitest';
import { conformanceSkipReason, podDriverConformance } from '../../src/conformance.js';

it('offers unique runnable cases with stable neutral identifiers', () => {
  expect(podDriverConformance.length).toBeGreaterThanOrEqual(15);
  expect(podDriverConformance.some((testCase) => testCase.id === 'C25')).toBe(true);
  expect(podDriverConformance.some((testCase) => testCase.id === 'C26')).toBe(true);
  expect(new Set(podDriverConformance.map((testCase) => testCase.id)).size).toBe(
    podDriverConformance.length,
  );
  for (const testCase of podDriverConformance) {
    expect(testCase.id).toMatch(/^C\d+$/);
    expect(testCase.title.length).toBeGreaterThan(0);
    expect(typeof testCase.run).toBe('function');
  }
});

it('explains when a backend lacks an optional feature', () => {
  const sampleCase = podDriverConformance.find((item) => item.id === 'C13');
  if (!sampleCase) throw new Error('Missing case');
  expect(conformanceSkipReason(sampleCase, [])).toMatch(/counters/);
  expect(conformanceSkipReason(sampleCase, ['counters'])).toMatch(/pause/);
  expect(conformanceSkipReason(sampleCase, ['counters', 'pause'])).toBeUndefined();
  for (const id of ['C21', 'C22']) {
    const testCase = podDriverConformance.find((item) => item.id === id);
    if (!testCase) throw new Error('Missing case');
    expect(conformanceSkipReason(testCase, ['root-exec'])).toMatch(/runtime-tmpfs/);
  }
});
