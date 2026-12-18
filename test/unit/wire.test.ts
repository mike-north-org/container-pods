/** The published vectors define the wire contract independently of the decoder. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeRequestLine, decodeStream, WireDecoder } from '../../src/wire.js';
import {
  WireDecoder as exportedDecoder,
  decodeRequestLine as exportedRequestDecoder,
} from '../../src/index.js';

interface Vector {
  name: string;
  hex: string;
  requestHex?: string;
  position: Parameters<typeof decodeStream>[1]['position'];
  decoded: unknown;
  samples?: { seq: string }[];
  error: string;
}

const vectors = JSON.parse(
  readFileSync(new URL('../../collector/fixtures/wire.json', import.meta.url), 'utf8'),
) as {
  valid: Vector[];
  invalid: Vector[];
  requests: { valid: Vector[]; invalid: Vector[] };
};

/** Exercise every two-read boundary and the single-byte transport case. */
function* splits(hex: string): Iterable<Buffer[]> {
  const bytes = Buffer.from(hex, 'hex');
  for (let i = 0; i <= bytes.length; i++) yield [bytes.subarray(0, i), bytes.subarray(i)];
  yield Array.from(bytes, (byte) => Buffer.from([byte]));
}

describe('collector wire vectors', () => {
  it('emits each frame in order when a transport read contains several frames', () => {
    const vector = vectors.valid[0];
    if (!vector) throw new Error('missing fixture');
    const frames: unknown[] = [];
    const decoder = new WireDecoder({ request: null, position: null }, undefined, (frame) => {
      frames.push(frame);
    });
    decoder.write(Buffer.from(vector.hex, 'hex'));
    decoder.finish();
    expect(frames).toEqual(vector.decoded);
  });
  it('exports the decoder through the package entry point', () => {
    expect(exportedDecoder).toBe(WireDecoder);
    expect(exportedRequestDecoder).toBe(decodeRequestLine);
  });
  for (const vector of vectors.valid) {
    it(vector.name, () => {
      const request = decodeRequestLine([Buffer.from(vector.requestHex ?? '6e756c6c0a', 'hex')]);
      for (const chunks of splits(vector.hex)) {
        const samples: unknown[] = [];
        const expected = vector.samples ?? [];
        const sequences = new Set(expected.map((sample) => sample.seq));
        expect(
          decodeStream(chunks, { request, position: vector.position }, (sample) => {
            if (sequences.has(sample.seq)) samples.push(sample);
          }),
        ).toEqual(vector.decoded);
        expect(samples).toEqual(expected);
        const incrementalSamples: unknown[] = [];
        const incremental = new WireDecoder({ request, position: vector.position }, (sample) => {
          if (sequences.has(sample.seq)) incrementalSamples.push(sample);
        });
        const frames = chunks.flatMap((chunk) => incremental.write(chunk));
        incremental.finish();
        expect(frames).toEqual(vector.decoded);
        expect(incrementalSamples).toEqual(expected);
      }
    });
  }
  for (const vector of vectors.invalid) {
    it(`rejects ${vector.name}`, () => {
      const request = decodeRequestLine([Buffer.from(vector.requestHex ?? '6e756c6c0a', 'hex')]);
      for (const chunks of splits(vector.hex)) {
        expect(() => decodeStream(chunks, { request, position: vector.position })).toThrow();
        expect(() => {
          const incremental = new WireDecoder({ request, position: vector.position });
          for (const chunk of chunks) incremental.write(chunk);
          incremental.finish();
        }).toThrow(vector.error);
      }
    });
  }
  for (const vector of vectors.requests.valid) {
    it(`accepts request ${vector.name}`, () => {
      for (const chunks of splits(vector.hex))
        expect(decodeRequestLine(chunks)).toEqual(vector.decoded);
    });
  }
  for (const vector of vectors.requests.invalid) {
    it(`rejects request ${vector.name}`, () => {
      for (const chunks of splits(vector.hex)) expect(() => decodeRequestLine(chunks)).toThrow();
    });
  }
});
