/** Verify that regeneration updates the intended record when bytes are shared. */
import { strict as assert } from 'node:assert'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const dir = mkdtempSync(join(tmpdir(), 'vectors-'))
try {
  for (const file of ['check.ts', 'wire.ts', 'wire.json']) cpSync(new URL(file, import.meta.url), join(dir, file))
  const path = join(dir, 'wire.json')
  const vectors = JSON.parse(readFileSync(path, 'utf8'))
  const first = vectors.valid[0]
  const duplicate = structuredClone(first)
  duplicate.name = 'regenerated duplicate'
  duplicate.decoded[0].host += 'x'
  vectors.valid.push(duplicate)
  writeFileSync(path, JSON.stringify(vectors, null, 2) + '\n')
  const result = spawnSync(process.execPath, [join(dir, 'check.ts'), '--write'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const updated = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(updated.valid[0].hex, first.hex)
  assert.notEqual(updated.valid.at(-1).hex, first.hex)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
