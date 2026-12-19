/** Captured series are accepted only when their complete state remains pristine. */
import { expect, it } from 'vitest';
import { selectBootstrapBaseline } from '../../src/lxd/bootstrap-baselines.js';
import { isPristineObservation } from '../../src/lxd/bootstrap-pristine.js';
import { pristine521, pristine610 } from '../../src/lxd/bootstrap-fixtures.js';

const accepted = (value: unknown) => isPristineObservation(value, selectBootstrapBaseline(value));

it.each([{ version: 'toString' }, { version: '__proto__' }, { version: '999.0' }, {}, null])(
  'does not recognize unlisted or malformed versions',
  (value) => {
    expect(selectBootstrapBaseline(value)).toBeUndefined();
  },
);

it.each([pristine521, pristine610])(
  'accepts a recorded series and its patch updates',
  (fixture) => {
    expect(accepted(fixture)).toBe(true);
    expect(accepted({ ...fixture, version: fixture.version.replace(/\d+$/, '999') })).toBe(true);
  },
);

it('refuses unknown series, extra resources, and changed stable values', () => {
  expect(accepted({ ...pristine610, version: '6.11.3' })).toBe(false);
  expect(accepted({ ...pristine610, instances: [{ name: 'guest' }] })).toBe(false);
  expect(accepted({ ...pristine610, clustered: true })).toBe(false);
});

it('requires valid variable fields', () => {
  expect(accepted({ ...pristine610, config: { 'volatile.uuid': 'invalid' } })).toBe(false);
  const observation = structuredClone(pristine610);
  observation.config['volatile.uuid'] = '12345678-1234-1234-1234-123456789abc';
  const operation = observation.operations.success[0];
  if (!operation) throw new Error('Missing captured operation');
  operation.id = '12345678-1234-1234-1234-123456789abc';
  operation.created_at = '2025-01-01T00:00:00Z';
  expect(accepted(observation)).toBe(true);
  operation.created_at = 'invalid';
  expect(accepted(observation)).toBe(false);
});
