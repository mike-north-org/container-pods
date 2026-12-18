/** Verify valid golden bytes with the independent reference encoder. */
import { readFileSync, writeFileSync } from 'node:fs'
import { decodeRequestLine, decodeStream, encodeStream } from './wire.ts'
import { deepStrictEqual } from 'node:assert/strict'

/** Exercise boundaries including empty reads and a byte at a time. */
function* splits(hex: string): Iterable<Buffer[]> {
  const bytes = Buffer.from(hex, 'hex')
  for (let i = 0; i <= bytes.length; i++) yield [bytes.subarray(0, i), bytes.subarray(i)]
  yield Array.from(bytes, byte => Buffer.from([byte]))
}

const path = new URL('./wire.json', import.meta.url)
const vectors = JSON.parse(readFileSync(path, 'utf8'))
for (const vector of vectors.valid) {
  const request = decodeRequestLine([Buffer.from(vector.requestHex ?? '6e756c6c0a', 'hex')])
  const actual = encodeStream(vector.decoded, { request, position: vector.position }).toString('hex')
  if (actual !== vector.hex) {
    if (!process.argv.includes('--write')) throw new Error(`reference mismatch: ${vector.name}`)
    vector.hex = actual
  }
  const expectedSamples = vector.samples ?? []
  const sequences = new Set(expectedSamples.map((sample: { seq: string }) => sample.seq))
  for (const chunks of splits(vector.hex)) {
    const samples: unknown[] = []
    const frames = decodeStream(chunks, { request, position: vector.position }, sample => {
      if (sequences.has(sample.seq)) samples.push(sample)
    })
    deepStrictEqual(frames, vector.decoded, vector.name)
    deepStrictEqual(samples, expectedSamples, vector.name)
  }
}
/** Malformed cases remain independently checked even though they cannot be encoded. */
function rejects(action: () => unknown, expected: string, name: string): void {
  try { action() } catch (error) {
    if (error instanceof Error && error.message === expected) return
    throw error
  }
  throw new Error(`accepted invalid vector: ${name}`)
}
for (const vector of vectors.invalid) {
  const request = decodeRequestLine([Buffer.from(vector.requestHex ?? '6e756c6c0a', 'hex')])
  for (const chunks of splits(vector.hex)) rejects(() => decodeStream(chunks, { request, position: vector.position }), vector.error, vector.name)
}
for (const vector of vectors.requests.valid) {
  for (const chunks of splits(vector.hex)) deepStrictEqual(decodeRequestLine(chunks), vector.decoded, vector.name)
}
for (const vector of vectors.requests.invalid) {
  for (const chunks of splits(vector.hex)) rejects(() => decodeRequestLine(chunks), vector.error, vector.name)
}
/** A new value after an empty schema needs a break, even across reads. */
const opening = { request: null, position: null }
const frames = [
  { kind: 'hello', host: 'host', timeline: 'boot', oldest: '0', newest: '1', opening: 'cold' },
  { kind: 'schema', revision: '1', series: [] },
  { kind: 'checkpoint', revision: '1', seq: '0', wall: '0', boot: '0', breaks: [], values: [] },
  { kind: 'schema', revision: '2', series: [{ id: 'g', subject: 'host', field: 'g', kind: 'gauge', unit: 'count', scale: 1 }] },
  { kind: 'checkpoint', revision: '2', seq: '1', wall: '1000', boot: '1000', breaks: [false], values: ['1'] },
  { kind: 'replay-end', seq: '1' },
] as const
rejects(() => encodeStream(frames, opening), 'checkpoint requires break for new value', 'empty schema')
const valid = frames.map(frame => frame.kind === 'checkpoint' && frame.seq === '1' ? { ...frame, breaks: [true] } : frame)
const bytes = encodeStream(valid, opening)
bytes[bytes.length - 9] = 0
for (const chunks of splits(bytes.toString('hex'))) rejects(() => decodeStream(chunks, opening), 'checkpoint requires break for new value', 'empty schema')
const cold = vectors.valid.find((vector: { name: string }) => vector.name.startsWith('cold opening,'))
if (!cold) throw new Error('missing cold stream')
const coldOpening = { request: decodeRequestLine([Buffer.from(cold.requestHex ?? '6e756c6c0a', 'hex')]), position: cold.position }
const coldFrames = decodeStream([Buffer.from(cold.hex, 'hex')], coldOpening)
for (const malformed of [
  coldFrames.map(frame => frame.kind === 'checkpoint' ? { ...frame, breaks: [] } : frame),
  coldFrames.map(frame => frame.kind === 'checkpoint' ? { ...frame, values: [] } : frame),
  coldFrames.map(frame => frame.kind === 'tick' ? { ...frame, values: [...frame.values, null] } : frame),
]) rejects(() => encodeStream(malformed, coldOpening), 'sample bitmap width', 'sample width')
if (process.argv.includes('--write')) writeFileSync(path, JSON.stringify(vectors, null, 2) + '\n')
