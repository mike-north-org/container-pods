/** A stopped bootstrap still reports every later stage without claiming work occurred. */
import { expect, it } from 'vitest';
import { finishBootstrapOutcomes } from '../../src/lxd/bootstrap-outcome.js';

it('marks dependent stages blocked after a failed installation', () => {
  const outcomes = finishBootstrapOutcomes(
    [
      { step: 'snapd', status: 'already-satisfied', evidence: { kind: 'snapd', version: '1' } },
      { step: 'install', status: 'unverified', reason: 'write-failed', mayHaveChanged: true },
    ],
    true,
  );
  expect(outcomes.map((entry) => entry.step)).toEqual([
    'snapd',
    'install',
    'ready',
    'initialize',
    'membership',
    'verify-access',
  ]);
  expect(outcomes.slice(2)).toEqual([
    { step: 'ready', status: 'skipped', reason: 'blocked' },
    { step: 'initialize', status: 'skipped', reason: 'blocked' },
    { step: 'membership', status: 'skipped', reason: 'blocked' },
    { step: 'verify-access', status: 'skipped', reason: 'blocked' },
  ]);
});

it('reports unrequested membership separately from blocked required stages', () => {
  const outcomes = finishBootstrapOutcomes(
    [{ step: 'snapd', status: 'failed', reason: 'read-failed', mayHaveChanged: false }],
    false,
  );
  expect(outcomes.at(-2)).toEqual({
    step: 'membership',
    status: 'skipped',
    reason: 'not-requested',
  });
  expect(outcomes.at(-1)).toEqual({
    step: 'verify-access',
    status: 'skipped',
    reason: 'not-requested',
  });
});
