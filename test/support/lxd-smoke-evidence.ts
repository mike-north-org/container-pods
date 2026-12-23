/** Evidence checks shared by the live smoke test and its deterministic fixtures. */
import { expect } from 'vitest';
import { findNodeAtLocation, parseTree } from 'jsonc-parser';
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
export function assertSampleProjection(raw: string, sample: PodSample): void {
  const expected = (value: number | undefined) =>
    value !== undefined && value > 0 ? value : undefined;
  const tree = parseTree(raw);
  if (!tree) throw new Error('Invalid state response');
  const token = findNodeAtLocation(tree, ['cpu', 'usage']);
  const cpu =
    token?.type === 'number' ? raw.slice(token.offset, token.offset + token.length) : undefined;
  const cpuValue = cpu !== undefined && /^\d+$/.test(cpu) ? BigInt(cpu) : undefined;
  const state = JSON.parse(raw) as { memory?: { usage?: number } };
  expect(sample.cpuNanoseconds).toBe(
    cpuValue !== undefined && cpuValue > 0n ? cpuValue : undefined,
  );
  expect(sample.memoryBytes).toBe(expected(state.memory?.usage));
}
