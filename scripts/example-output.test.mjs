/** The example's line protocol must report all observed outcomes. */
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { validateExampleOutput } from './example-output.mjs';

const valid =
  'running\nmemory=enforced\ncpu=enforced\nnode-memory=1024\npod-memory=256\npod-cpu=5\nstopped\nremoved\n';
test('accepts complete observations and rejects missing or invalid outcomes', () => {
  assert.doesNotThrow(() => validateExampleOutput(valid));
  for (const invalid of [
    valid.replace('running\n', ''),
    valid.replace('cpu=enforced', 'cpu=configured-only'),
    valid.replace('pod-memory=256', 'pod-memory=unknown'),
    valid.replace('removed\n', ''),
  ]) {
    assert.throws(() => validateExampleOutput(invalid));
  }
});
