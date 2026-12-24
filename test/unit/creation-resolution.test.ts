import { describe, expect, it } from 'vitest';
import { resolveCreation } from '../../src/creation-resolution.js';

describe('creation token observations', () => {
  it('distinguishes absence, a matching token, and another pod while retaining identity', async () => {
    const pod = {
      name: 'work',
      status: 'stopped' as const,
      rawStatus: 'stopped',
      metadata: { token: 'mine' },
      instanceId: 'incarnation',
    };
    expect(
      await resolveCreation({ get: () => Promise.resolve(undefined) }, 'work', 'token', 'mine'),
    ).toEqual({ status: 'absent' });
    expect(
      await resolveCreation({ get: () => Promise.resolve(pod) }, 'work', 'token', 'mine'),
    ).toEqual({ status: 'matching', instanceId: 'incarnation' });
    expect(
      await resolveCreation({ get: () => Promise.resolve(pod) }, 'work', 'token', 'other'),
    ).toEqual({ status: 'different', instanceId: 'incarnation' });
  });

  it('does not treat an inherited property as metadata and propagates observation failures', async () => {
    const pod = {
      name: 'work',
      status: 'stopped' as const,
      rawStatus: 'stopped',
      metadata: {},
    };
    expect(
      await resolveCreation({ get: () => Promise.resolve(pod) }, 'work', 'toString', 'x'),
    ).toEqual({ status: 'different' });
    const failure = new Error('unavailable');
    await expect(
      resolveCreation({ get: () => Promise.reject(failure) }, 'work', 'token', 'x'),
    ).rejects.toBe(failure);
  });
});
