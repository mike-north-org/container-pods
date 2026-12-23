/** Evidence checks shared by the live smoke test and its deterministic fixtures. */
import { expect } from 'vitest';
import type { PodSample } from '../../src/pod-driver.js';

type Operation = { resources?: Record<string, string[]>; metadata?: Record<string, unknown> };

/** Keep the selected provider reference in the field in which it was observed. */
export function selectOperationReference(operation: Operation, path: string): object {
  const matches = (url: string) => new URL(url, 'http://localhost').pathname === path;
  for (const [key, urls] of Object.entries(operation.resources ?? {})) {
    const selected = urls.find(matches);
    if (selected !== undefined) return { status_code: 103, resources: { [key]: [selected] } };
  }
  for (const key of ['entity_url', 'original_entity_url']) {
    const value = operation.metadata?.[key];
    if (typeof value === 'string' && matches(value)) {
      return { status_code: 103, metadata: { [key]: value } };
    }
  }
  throw new Error(`Expected operation reference ${path}`);
}

/** Supported LTS reports the parent; newer daemons report the deleted backup. */
export function backupDeleteReference(version: string, parent: string, child: string): string {
  return version.startsWith('5.21.') ? parent : child;
}

/** Compare the sample with the same provider response, including unavailable counters. */
export function assertSampleProjection(
  state: { cpu?: { usage?: number }; memory?: { usage?: number } },
  sample: PodSample,
): void {
  const expected = (value: number | undefined) =>
    value !== undefined && value > 0 ? value : undefined;
  const cpu = expected(state.cpu?.usage);
  expect(sample.cpuNanoseconds).toBe(cpu === undefined ? undefined : BigInt(cpu));
  expect(sample.memoryBytes).toBe(expected(state.memory?.usage));
}
