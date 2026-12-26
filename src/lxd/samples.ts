/** Interpret resource observations without inventing unavailable counters. */

import type { PodSample } from '../pod-driver.js';
import { providerError } from '../mutation-error.js';

/** Marks a numeric token recovered directly from JSON source. */
const numericSource = Symbol('numeric source');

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

/** Project usable counters, omitting zeroes whose availability LXD cannot establish. */
export function parseSample(output: string): PodSample {
  // The source supplied to the reviver retains integer digits lost by JSON numbers.
  let value: unknown;
  try {
    value = JSON.parse(output, (key, value: unknown, context?: { source?: string }) => {
      if (
        key === 'usage' &&
        typeof value === 'number' &&
        context?.source &&
        /^\d+$/.test(context.source)
      ) {
        return { [numericSource]: context.source, value };
      }
      return value;
    }) as unknown;
  } catch (error) {
    throw providerError('Invalid LXD resource response', { output, error });
  }
  const state = object(value);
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
  const stopped = state['status'] === 'Stopped' || state['status_code'] === 102;
  const cpu =
    !stopped &&
    typeof state['cpu'] === 'object' &&
    state['cpu'] !== null &&
    !Array.isArray(state['cpu'])
      ? (state['cpu'] as Record<string, unknown>)
      : {};
  const memory = state['memory'] == null ? {} : object(state['memory']);
  const disk = state['disk'] == null ? {} : object(state['disk']);
  const cpuUsage = cpu['usage'];
  const cpuValue =
    typeof cpuUsage === 'object' &&
    cpuUsage !== null &&
    numericSource in cpuUsage &&
    typeof cpuUsage[numericSource] === 'string'
      ? BigInt(cpuUsage[numericSource])
      : undefined;
  const memoryUsage = memory['usage'];
  const memoryValue = counter(
    typeof memoryUsage === 'object' &&
      memoryUsage !== null &&
      numericSource in memoryUsage &&
      'value' in memoryUsage
      ? memoryUsage.value
      : memoryUsage,
  );
  const swapValue = counter(memory['swap_usage']);
  // LXD uses zero both for measurements and unavailable accounting.
  const diskBytes: [string, number][] = [];
  for (const [name, data] of Object.entries(disk)) {
    const raw = object(data)['usage'];
    const usage = counter(
      typeof raw === 'object' && raw !== null && numericSource in raw && 'value' in raw
        ? raw.value
        : raw,
    );
    if (usage !== undefined && usage > 0) diskBytes.push([name, usage]);
  }
  return {
    ...(!stopped && cpuValue !== undefined && cpuValue > 0 ? { cpuNanoseconds: cpuValue } : {}),
    ...(!stopped && memoryValue !== undefined && memoryValue > 0
      ? { memoryBytes: memoryValue }
      : {}),
    ...(!stopped && swapValue !== undefined && swapValue > 0 ? { swapBytes: swapValue } : {}),
    // LXD device names include __proto__, which assignment to an object would drop.
    ...(diskBytes.length ? { diskBytes: Object.fromEntries(diskBytes) } : {}),
  };
}
