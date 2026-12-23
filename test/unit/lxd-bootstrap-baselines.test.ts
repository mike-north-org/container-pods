/** Captured series are accepted only when their complete state remains pristine. */
import { expect, it } from 'vitest';
import { selectBootstrapBaseline } from '../../src/lxd/bootstrap-baselines.js';
import { isPristineObservation, pristineDifferences } from '../../src/lxd/bootstrap-pristine.js';
import { pristine521, pristine610 } from '../../src/lxd/bootstrap-fixtures.js';

const accepted = (value: unknown) => isPristineObservation(value, selectBootstrapBaseline(value));

/** LXD groups operations by lifecycle state before rendering each operation's current state. */
const operationStatuses = [
  ['Pending', 105],
  ['Running', 103],
  ['Cancelling', 104],
  ['Success', 200],
  ['Failure', 400],
  ['Cancelled', 401],
] as const;

/** The bucket and rendered status can differ when the operation changes state during listing. */
const operationStates = operationStatuses.flatMap(([bucketStatus]) =>
  operationStatuses.map(([status, status_code]) => ({
    bucket: bucketStatus.toLowerCase(),
    status,
    status_code,
  })),
);

it.each(operationStates)(
  'ignores startup tasks in the $bucket bucket rendered as $status ($status_code)',
  ({ bucket, status, status_code }) => {
    for (const fixture of [pristine521, pristine610]) {
      const observation = {
        ...fixture,
        operations: {
          [bucket]: fixture.operations.success.map(
            ({ class: operationClass, description, resources }) => ({
              class: operationClass,
              description,
              resources,
              status,
              status_code,
              err: status === 'Failure' ? 'Task failed' : '',
            }),
          ),
        },
      };
      expect(accepted(observation)).toBe(true);
      expect(pristineDifferences(observation, fixture)).toEqual([]);
    }
  },
);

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

it.each([pristine521, pristine610])(
  'accepts startup tasks in daemon enumeration order, including a task still running',
  (fixture) => {
    const success = [...fixture.operations.success].reverse();
    const reordered = { ...fixture, operations: { success } };
    expect(accepted(reordered)).toBe(true);
    const task = success.pop();
    if (!task) throw new Error('Missing captured startup task');
    const running = { ...task, status: 'Running', status_code: 103 };
    const starting = { ...fixture, operations: { success, running: [running] } };
    expect(accepted(starting)).toBe(true);
    expect(pristineDifferences(starting, fixture)).toEqual([]);
    for (const operations of [{ success, running: [] }, {}]) {
      const expired = { ...starting, operations };
      expect(accepted(expired)).toBe(true);
      expect(pristineDifferences(expired, fixture)).toEqual([]);
    }
    expect(
      accepted({
        ...starting,
        operations: { success, running: [{ ...running, description: 'Creating instance' }] },
      }),
    ).toBe(false);
    expect(
      accepted({
        ...starting,
        operations: {
          success,
          running: [{ ...running, resources: { instances: ['/1.0/instances/guest'] } }],
        },
      }),
    ).toBe(false);
    expect(accepted({ ...starting, operations: { success, running: [running, running] } })).toBe(
      true,
    );
    expect(
      accepted({ ...starting, operations: { success, running: [{ ...running, class: 'token' }] } }),
    ).toBe(false);
  },
);

it('requires valid variable fields', () => {
  expect(accepted({ ...pristine610, config: { 'volatile.uuid': 'invalid' } })).toBe(false);
  const observation = structuredClone(pristine610);
  observation.config['volatile.uuid'] = '12345678-1234-1234-1234-123456789abc';
  const operation = observation.operations.success[0];
  if (!operation) throw new Error('Missing captured operation');
  operation.id = '12345678-1234-1234-1234-123456789abc';
  operation.created_at = '2025-01-01T00:00:00Z';
  expect(accepted(observation)).toBe(true);
});

it('reports only actual differences, including malformed variable values and missing fields', () => {
  const observation = structuredClone(pristine610);
  observation.config['volatile.uuid'] = 'private-invalid-value';
  const operation = observation.operations.success[0];
  if (!operation) throw new Error('Missing captured operation');
  operation.description = 'another-private-value';
  const altered = { ...observation, profiles: [], extra: ['private'] };
  const differences = pristineDifferences(altered, pristine610);
  expect(differences).toEqual(
    expect.arrayContaining([
      { path: '/config/volatile.uuid', observed: 'string', expected: 'string' },
      { path: '/operations/success/0/description', observed: 'string', expected: 'string' },
      { path: '/profiles/0', observed: 'missing', expected: 'object' },
      { path: '/extra', observed: 'array', expected: 'missing' },
    ]),
  );
  expect(JSON.stringify(differences)).not.toContain('private');
  expect(pristineDifferences(pristine610, pristine610)).toEqual([]);
});
