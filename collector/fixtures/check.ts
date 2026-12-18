/** Verify valid golden bytes with the independent reference encoder. */
import { readFileSync, writeFileSync } from 'node:fs'
import { decodeRequestLine, decodeStream, encodeStream } from './wire.ts'

const path = new URL('./wire.json', import.meta.url)
let source = readFileSync(path, 'utf8')
const vectors = JSON.parse(source)
for (const vector of vectors.valid) {
  const request = decodeRequestLine([Buffer.from(vector.requestHex ?? '6e756c6c0a', 'hex')])
  const actual = encodeStream(vector.decoded, { request, position: vector.position }).toString('hex')
  if (actual !== vector.hex) {
    if (!process.argv.includes('--write')) throw new Error(`reference mismatch: ${vector.name}`)
    source = source.replace(`"hex": "${vector.hex}"`, `"hex": "${actual}"`)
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
  rejects(() => decodeStream([Buffer.from(vector.hex, 'hex')], { request, position: vector.position }), vector.error, vector.name)
}
for (const vector of vectors.requests.valid) {
  const actual = decodeRequestLine([Buffer.from(vector.hex, 'hex')])
  if (JSON.stringify(actual) !== JSON.stringify(vector.decoded)) throw new Error(`request mismatch: ${vector.name}`)
}
for (const vector of vectors.requests.invalid) {
  rejects(() => decodeRequestLine([Buffer.from(vector.hex, 'hex')]), vector.error, vector.name)
}
if (process.argv.includes('--write')) writeFileSync(path, source)
