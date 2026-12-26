/** Resource counters are exact or unavailable, whatever numbers and shapes the provider returns. */
import { describe, expect, it } from 'vitest';
import { parseSample } from '../../src/lxd/samples.js';
import {
  forEachCase,
  reportsOnly,
  seededCases,
  structuralMutations,
  type SeededRandom,
} from '../support/seeded-cases.js';

const state = {
  status: 'Running',
  status_code: 103,
  cpu: { usage: 101 },
  memory: { usage: 102, swap_usage: 103 },
  disk: { root: { usage: 104 }, data: { usage: 105 } },
};
const errors =
  /^(?:Invalid LXD resource (?:object|counter|state|response)|Conflicting LXD resource state)$/;

describe('LXD sample properties', () => {
  it('rejects or omits every single malformed field instead of reporting another value', async () => {
    const reference = {
      cpuNanoseconds: 101n,
      memoryBytes: 102,
      swapBytes: 103,
      diskBytes: { root: 104, data: 105 },
    };
    expect(parseSample(JSON.stringify(state))).toEqual(reference);
    await forEachCase(structuralMutations(state), ({ path, change, payload }) => {
      let sample;
      try {
        sample = parseSample(JSON.stringify(payload));
      } catch (error) {
        expect((error as Error).message).toMatch(errors);
        return;
      }
      expect({ path, change, valid: reportsOnly(sample, reference) }).toEqual({
        path,
        change,
        valid: true,
      });
    });
  });

  it('reports each integer exactly or not at all across the 53-bit and 64-bit boundaries', async () => {
    const generate = (random: SeededRandom) => {
      const boundary = 1n << BigInt(random.pick([31, 32, 52, 53, 54, 62, 63, 64]));
      const magnitude = boundary + BigInt(random.int(9) - 4);
      return (random.int(4) === 0 ? -magnitude : magnitude).toString();
    };
    await forEachCase(seededCases(500, generate), ({ input: token }) => {
      const exact = BigInt(token);
      const read = (json: string) => {
        try {
          return parseSample(`{"status":"Running",${json}}`);
        } catch (error) {
          expect((error as Error).message).toBe('Invalid LXD resource counter');
          return undefined;
        }
      };
      expect(read(`"cpu":{"usage":${token}}`)).toEqual(exact > 0n ? { cpuNanoseconds: exact } : {});
      const representable = exact > 0n && exact <= BigInt(Number.MAX_SAFE_INTEGER);
      const memory = read(`"memory":{"usage":${token}}`)?.memoryBytes;
      const swap = read(`"memory":{"swap_usage":${token}}`)?.swapBytes;
      const disk = read(`"disk":{"root":{"usage":${token}}}`)?.diskBytes?.['root'];
      for (const value of [memory, swap, disk])
        expect(value).toBe(representable ? Number(exact) : undefined);
    });
  });

  it('never reports a fractional, negative or overflowing counter', () => {
    for (const token of ['0.5', '-1', '-0', '1e400', '-1e400', '1.5e0', '1e20']) {
      for (const json of [
        `{"cpu":{"usage":${token}}}`,
        `{"memory":{"usage":${token}}}`,
        `{"memory":{"swap_usage":${token}}}`,
        `{"disk":{"root":{"usage":${token}}}}`,
      ]) {
        let sample = {};
        try {
          sample = parseSample(json);
        } catch (error) {
          expect((error as Error).message).toBe('Invalid LXD resource counter');
        }
        expect(sample, json).toEqual({});
      }
    }
  });

  it('keeps disks whose device names collide with object properties', () => {
    const sample = parseSample(
      '{"disk":{"__proto__":{"usage":1},"constructor":{"usage":2},"usage":{"usage":3}}}',
    );
    expect(Object.entries(sample.diskBytes ?? {})).toEqual([
      ['__proto__', 1],
      ['constructor', 2],
      ['usage', 3],
    ]);
  });
});
