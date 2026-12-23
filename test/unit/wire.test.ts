/** The published vectors define the wire contract independently of the decoder. */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { decodeRequestLine, decodeStream, WireDecoder } from '../../src/wire.js';
import { encodeStream as encodeFixtureStream } from '../../collector/fixtures/wire.js';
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
  it('accepts fractional scale metadata outside the series scale field', () => {
    const fixture = vectors.valid[0];
    if (!fixture) throw new Error('missing fixture');
    const hello = Buffer.from(fixture.hex, 'hex').subarray(0, 28);
    const json = Buffer.from(
      '[{"id":"x","subject":"s","field":"f","kind":"counter","unit":"u","scale":1,"extra":{"scale":1.5}}]',
    );
    const payload = Buffer.concat([Buffer.from([1, json.length]), json]);
    const header = Buffer.alloc(6);
    header[0] = 1;
    header[1] = 2;
    header.writeUInt32LE(payload.length, 2);
    const decoder = new WireDecoder({ request: null, position: null });
    expect(() => decoder.write(Buffer.concat([hello, header, payload]))).not.toThrow();
  });
  it('rejects finalization inside a sample callback', () => {
    const fixture = vectors.valid[0];
    if (!fixture) throw new Error('missing fixture');
    let rejected = false;
    const decoder = new WireDecoder({ request: null, position: null }, (sample) => {
      if (sample.seq === '1') {
        try {
          decoder.finish();
        } catch {
          rejected = true;
        }
      }
    });
    decoder.write(Buffer.from(fixture.hex, 'hex'));
    expect(rejected).toBe(true);
  });
  it('rejects trailing bytes when a terminal callback finalizes the decoder', () => {
    const vector = vectors.valid[0];
    if (!vector) throw new Error('missing fixture');
    const bytes = Buffer.concat([Buffer.from(vector.hex, 'hex'), Buffer.from([1])]);
    const decoder = new WireDecoder({ request: null, position: null }, undefined, (frame) => {
      if (frame.kind === 'end') decoder.finish();
    });
    expect(() => decoder.write(bytes)).toThrow('truncated frame');
  });
  it('reuses bounded staging across byte-at-a-time input', () => {
    const vector = vectors.valid[0];
    if (!vector) throw new Error('missing fixture');
    const decoder = new WireDecoder({ request: null, position: null });
    let backing: ArrayBufferLike | undefined;
    for (const byte of Buffer.from(vector.hex, 'hex')) {
      decoder.consume(Buffer.from([byte]));
      const staging = (decoder as unknown as { staging?: Buffer }).staging;
      if (staging) {
        backing ??= staging.buffer;
        expect(staging.buffer).toBe(backing);
        expect(staging.byteLength).toBeLessThanOrEqual(65542);
      }
    }
    decoder.finish();
  });
  it('does not repeatedly concatenate a growing partial frame', () => {
    const vector = vectors.valid[0];
    if (!vector) throw new Error('missing fixture');
    const bytes = Buffer.from(vector.hex, 'hex');
    const concat = vi.spyOn(Buffer, 'concat');
    try {
      const decoder = new WireDecoder({ request: null, position: null });
      for (const byte of bytes) decoder.consume(Buffer.from([byte]));
      decoder.finish();
      const copied = concat.mock.calls.reduce(
        (total, [parts]) => total + parts.reduce((sum, part) => sum + part.byteLength, 0),
        0,
      );
      expect(copied).toBeLessThan(bytes.length * 4);
    } finally {
      concat.mockRestore();
    }
  });
  it('does not accumulate frames in callback-only mode', () => {
    const vector = vectors.valid[0];
    if (!vector) throw new Error('missing fixture');
    const bytes = Buffer.from(vector.hex, 'hex');
    const push = vi.spyOn(Array.prototype, 'push');
    try {
      const decoder = new WireDecoder({ request: null, position: null });
      decoder.consume(bytes);
      decoder.finish();
      const retained = push.mock.calls
        .flat()
        .filter((value: unknown) => typeof value === 'object' && value !== null && 'kind' in value);
      expect(retained).toEqual([]);
    } finally {
      push.mockRestore();
    }
  });
  it('does not retain a large transport allocation after complete frames', () => {
    const opening = { request: null, position: null };
    const frames: Parameters<typeof encodeFixtureStream>[0][number][] = [
      { kind: 'hello', host: 'h', timeline: 't', oldest: '0', newest: '0', opening: 'cold' },
      { kind: 'schema', revision: '0', series: [] },
      { kind: 'checkpoint', revision: '0', seq: '0', wall: '0', boot: '0', breaks: [], values: [] },
      { kind: 'replay-end', seq: '0' },
    ];
    for (let i = 1; i <= 160000; i++)
      frames.push({ kind: 'tick', revision: '0', seq: String(i), elapsed: '1', values: [] });
    const bytes = encodeFixtureStream(frames, opening);
    let count = 0;
    const decoder = new WireDecoder(opening, undefined, () => {
      count++;
    });
    decoder.consume(bytes);
    expect(count).toBe(frames.length);
    const pending = (decoder as unknown as { pending: Buffer }).pending;
    expect(pending.buffer.byteLength).toBeLessThanOrEqual(65542);
    decoder.finish();
    expect(decodeStream([bytes], opening)).toHaveLength(frames.length);
  });
  it('enforces the request byte limit before parsing an overlong line', () => {
    expect(() => decodeRequestLine([Buffer.from(`${' '.repeat(256)}\n`)])).toThrow(
      'oversized request line',
    );
  });
  it('rejects a fractional scale even when JSON number conversion rounds it to one', () => {
    const fixture = vectors.valid[0];
    if (!fixture) throw new Error('missing fixture');
    const hello = Buffer.from(fixture.hex, 'hex').subarray(0, 28);
    const json = Buffer.from(
      '[{"id":"x","subject":"s","field":"f","kind":"counter","unit":"u","scale":1.0000000000000001}]',
    );
    const payload = Buffer.concat([Buffer.from([1, json.length]), json]);
    const header = Buffer.alloc(6);
    header[0] = 1;
    header[1] = 2;
    header.writeUInt32LE(payload.length, 2);
    expect(() => decodeStream([hello, header, payload], { request: null, position: null })).toThrow(
      'invalid schema',
    );
  });
  it('keeps malformed schema text out of the error message', () => {
    const fixture = vectors.valid[0];
    if (!fixture) throw new Error('missing fixture');
    const hello = Buffer.from(fixture.hex, 'hex').subarray(0, 28);
    const json = Buffer.from('{provider-sentinel-42');
    const payload = Buffer.concat([Buffer.from([1, json.length]), json]);
    const header = Buffer.alloc(6);
    header[0] = 1;
    header[1] = 2;
    header.writeUInt32LE(payload.length, 2);
    let failure: unknown;
    try {
      decodeStream([hello, header, payload], { request: null, position: null });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      message: 'Invalid schema JSON',
      providerDiagnostic: { text: json.toString() },
    });
  });
  it.each([
    ['cold opening, replay boundary, live tick and shutdown', 3],
    ['warm opening starts with a tick', 1],
  ])('rejects frame-aligned EOF before replay ends: %s', (name, count) => {
    const vector = vectors.valid.find((item) => item.name === name);
    if (!vector) throw new Error('missing fixture');
    const bytes = Buffer.from(vector.hex, 'hex');
    let offset = 0;
    for (let i = 0; i < count; i++) offset += 6 + bytes.readUInt32LE(offset + 2);
    const request = decodeRequestLine([Buffer.from(vector.requestHex ?? '6e756c6c0a', 'hex')]);
    expect(() =>
      decodeStream([bytes.subarray(0, offset)], { request, position: vector.position }),
    ).toThrow('incomplete stream');
  });
  it('allows finalization from the callback for a terminal frame', () => {
    const vector = vectors.valid.find((item) =>
      (item.decoded as { kind: string }[]).some((frame) => frame.kind === 'end'),
    );
    if (!vector) throw new Error('missing terminal fixture');
    const request = decodeRequestLine([Buffer.from(vector.requestHex ?? '6e756c6c0a', 'hex')]);
    const decoder = new WireDecoder({ request, position: vector.position }, undefined, (frame) => {
      if (frame.kind === 'end') decoder.finish();
    });
    expect(() => decoder.write(Buffer.from(vector.hex, 'hex'))).not.toThrow();
  });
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
        const allSequences: string[] = [];
        const expectedSequences = (vector.decoded as { kind: string; seq?: string }[])
          .filter((frame) => frame.kind === 'checkpoint' || frame.kind === 'tick')
          .map((frame) => frame.seq);
        const expected = vector.samples ?? [];
        const sequences = new Set(expected.map((sample) => sample.seq));
        expect(
          decodeStream(chunks, { request, position: vector.position }, (sample) => {
            allSequences.push(sample.seq);
            if (sequences.has(sample.seq)) samples.push(sample);
          }),
        ).toEqual(vector.decoded);
        expect(samples).toEqual(expected);
        expect(allSequences).toEqual(expectedSequences);
        const incrementalSamples: unknown[] = [];
        const incrementalSequences: string[] = [];
        const incremental = new WireDecoder({ request, position: vector.position }, (sample) => {
          incrementalSequences.push(sample.seq);
          if (sequences.has(sample.seq)) incrementalSamples.push(sample);
        });
        const frames = chunks.flatMap((chunk) => incremental.write(chunk));
        incremental.finish();
        expect(frames).toEqual(vector.decoded);
        expect(incrementalSamples).toEqual(expected);
        expect(incrementalSequences).toEqual(expectedSequences);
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
      for (const chunks of splits(vector.hex))
        expect(() => decodeRequestLine(chunks)).toThrow(vector.error);
    });
  }
});
