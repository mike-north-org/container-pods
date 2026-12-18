import { expect, it } from 'vitest';
import { podDriverConformance } from '../../src/conformance.js';

it('offers unique runnable cases with stable neutral identifiers', () => {
  expect(podDriverConformance.length).toBeGreaterThanOrEqual(15);
  expect(podDriverConformance.some((testCase) => testCase.id === 'C25')).toBe(true);
  expect(new Set(podDriverConformance.map((testCase) => testCase.id)).size).toBe(
    podDriverConformance.length,
  );
  for (const testCase of podDriverConformance) {
    expect(testCase.id).toMatch(/^C\d+$/);
    expect(testCase.title.length).toBeGreaterThan(0);
    expect(typeof testCase.run).toBe('function');
  }
});
