/** Interpret resource observations without inventing unavailable counters. */

import type { PodSample } from '../pod-driver.js';

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Invalid LXD resource object');
  }
  return value as Record<string, unknown>;
}

function counter(value: unknown): number | undefined {
  if (value === undefined || value === -1) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('Invalid LXD resource counter');
  }
  return value;
}

/** Decode a state response, preserving the distinction between zero and unavailable. */
export function parseSample(output: string): PodSample {
  const state = object(JSON.parse(output) as unknown);
  const status = state['status'];
  const statusCode = state['status_code'];
  if (
    (status !== undefined && typeof status !== 'string') ||
    (statusCode !== undefined && (typeof statusCode !== 'number' || !Number.isInteger(statusCode)))
  ) {
    throw new Error('Invalid LXD resource state');
  }
  const knownStates: Readonly<Record<string, number>> = { Stopped: 102, Running: 103, Frozen: 110 };
  if (typeof status === 'string' && typeof statusCode === 'number') {
    const expected = knownStates[status];
    const knownCode = Object.values(knownStates).includes(statusCode);
    if (
      (expected !== undefined && expected !== statusCode) ||
      (expected === undefined && knownCode)
    ) {
      throw new Error('Conflicting LXD resource state');
    }
  }
  const cpu = state['cpu'] == null ? {} : object(state['cpu']);
  const memory = state['memory'] == null ? {} : object(state['memory']);
  const disk = state['disk'] == null ? {} : object(state['disk']);
  const cpuValue = counter(cpu['usage']);
  const memoryValue = counter(memory['usage']);
  const swapValue = counter(memory['swap_usage']);
  const stopped = state['status'] === 'Stopped' || state['status_code'] === 102;
  const live =
    status === 'Running' || status === 'Frozen' || statusCode === 103 || statusCode === 110;
  const diskBytes: Record<string, number> = {};
  for (const [name, data] of Object.entries(disk)) {
    const usage = counter(object(data)['usage']);
    if (usage !== undefined && (usage > 0 || live)) diskBytes[name] = usage;
  }
  return {
    ...(!stopped && cpuValue !== undefined && (cpuValue > 0 || live)
      ? { cpuNanoseconds: cpuValue }
      : {}),
    ...(!stopped && memoryValue !== undefined && (memoryValue > 0 || live)
      ? { memoryBytes: memoryValue }
      : {}),
    ...(!stopped && swapValue !== undefined && (swapValue > 0 || live)
      ? { swapBytes: swapValue }
      : {}),
    ...(Object.keys(diskBytes).length ? { diskBytes } : {}),
  };
}
