/** Verify valid golden bytes with the independent reference encoder. */
import { readFileSync, writeFileSync } from 'node:fs'
import { decodeRequestLine, encodeStream } from './wire.ts'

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
if (process.argv.includes('--write')) writeFileSync(path, source)
