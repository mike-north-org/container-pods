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
  const pauseCase = podDriverConformance.find((item) => item.id === 'C6');
  if (!pauseCase) throw new Error('Missing case');
  expect(conformanceSkipReason(pauseCase, [])).toMatch(/pause/);
  expect(conformanceSkipReason(pauseCase, ['pause'])).toBeUndefined();
  const fenceCase = podDriverConformance.find((item) => item.id === 'C29');
  if (!fenceCase) throw new Error('Missing case');
  expect(conformanceSkipReason(fenceCase, [])).toMatch(/fenced-restart-resume/);
  expect(conformanceSkipReason(fenceCase, ['fenced-restart-resume'])).toBeUndefined();
  const basicFence = podDriverConformance.find((item) => item.id === 'C16');
  if (!basicFence) throw new Error('Missing case');
  expect(conformanceSkipReason(basicFence, [])).toBeUndefined();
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
  const runtimePause = podDriverConformance.find((item) => item.id === 'C22');
  if (!runtimePause) throw new Error('Missing case');
  expect(conformanceSkipReason(runtimePause, ['root-exec', 'runtime-tmpfs'])).toMatch(/pause/);
  expect(
    conformanceSkipReason(runtimePause, ['root-exec', 'runtime-tmpfs', 'pause']),
  ).toBeUndefined();
});
