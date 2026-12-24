/** The induced failure is accepted only when cleanup introduced no error. */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { assertExpectedFailure } from './assert-lxd-failure.mjs';

test('requires exactly the expected post-creation failure', () => {
  const expected = new Error(
    'Template launch failed: {"kind":"create","status":"failed","error":"Template step failed","providerDiagnostic":"induced failure after instance creation"}',
  );
  assert.doesNotThrow(() => assertExpectedFailure(new AggregateError([expected])));
  assert.throws(() =>
    assertExpectedFailure(new AggregateError([expected, new Error('cleanup failed')])),
  );
  assert.throws(() => assertExpectedFailure(new Error('registry failed')));
});
