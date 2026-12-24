import { describe, expect, it } from 'vitest';
import { resolveCreation } from '../../src/creation-resolution.js';

describe('creation token observations', () => {
  it('reports an undecidable committed-slot observation', async () => {
    expect(
      await resolveCreation(
        {
          kind: 'bare-linux',
          get: () => Promise.resolve(undefined),
          observeCreation: () => Promise.resolve('undecidable' as const),
        },
        'work',
        'token',
        'mine',
      ),
    ).toEqual({ status: 'undecidable' });
  });
  it('distinguishes absence, a matching token, and another pod while retaining identity', async () => {
    const pod = {
      name: 'work',
      status: 'stopped' as const,
      rawStatus: 'stopped',
      metadata: { token: 'mine' },
      instanceId: 'incarnation',
    };
    expect(
      await resolveCreation(
        { kind: 'lxd', get: () => Promise.resolve(undefined) },
        'work',
        'token',
        'mine',
      ),
    ).toEqual({ status: 'absent' });
    expect(
      await resolveCreation(
        { kind: 'lxd', get: () => Promise.resolve(pod) },
        'work',
        'token',
        'mine',
      ),
    ).toEqual({ status: 'matching', instanceId: 'incarnation' });
    expect(
      await resolveCreation(
        { kind: 'lxd', get: () => Promise.resolve(pod) },
        'work',
        'token',
        'other',
      ),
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
      await resolveCreation(
        { kind: 'lxd', get: () => Promise.resolve(pod) },
        'work',
        'toString',
        'x',
      ),
    ).toEqual({ status: 'different' });
    const failure = new Error('unavailable');
    await expect(
      resolveCreation({ kind: 'lxd', get: () => Promise.reject(failure) }, 'work', 'token', 'x'),
    ).rejects.toBe(failure);
  });

  it('requires bare creation provenance to match the observed incarnation', async () => {
    const pod = {
      name: 'work',
      status: 'stopped' as const,
      rawStatus: 'stopped',
      metadata: { token: 'mine' },
      instanceId: 'new',
      creationInstanceId: 'old',
    };
    const driver = { kind: 'bare-linux', get: () => Promise.resolve(pod) };
    expect(await resolveCreation(driver, 'work', 'token', 'mine')).toEqual({
      status: 'different',
      instanceId: 'new',
    });
    expect(
      await resolveCreation(
        { ...driver, get: () => Promise.resolve({ ...pod, creationInstanceId: 'new' }) },
        'work',
        'token',
        'mine',
      ),
    ).toEqual({ status: 'matching', instanceId: 'new' });
    expect(
      await resolveCreation(
        {
          ...driver,
          get: () =>
            Promise.resolve({
              name: pod.name,
              status: pod.status,
              rawStatus: pod.rawStatus,
              metadata: pod.metadata,
              instanceId: pod.instanceId,
            }),
        },
        'work',
        'token',
        'mine',
      ),
    ).toEqual({ status: 'different', instanceId: 'new' });
    expect(
      await resolveCreation({ kind: 'lxd', get: driver.get }, 'work', 'token', 'mine'),
    ).toEqual({
      status: 'different',
      instanceId: 'new',
    });
  });
});
