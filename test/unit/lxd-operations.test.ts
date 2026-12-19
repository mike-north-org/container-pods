import { describe, expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { Exec } from '../../src/exec.js';
import { hasPendingOperation } from '../../src/lxd/operations.js';
import { LxdOperationObservationError } from '../../src/index.js';

describe('pending LXD operations', () => {
  it('forwards the origin and reports typed observation failures', async () => {
    const ref = (url: string) =>
      JSON.stringify([{ status_code: 103, metadata: { entity_url: url } }]);
    const make = (exec: Exec) =>
      createLxdDriver({ project: 'default', exec, canStart: () => true });
    const result = (
      stdout: string,
      exitCode: number | null = 0,
      signal: NodeJS.Signals | null = null,
    ) => ({ stdout, stderr: '', exitCode, signal });
    const same = make(() =>
      Promise.resolve(result(ref('https://example.com/1.0/instances/ctr-1'))),
    );
    expect(await same.pendingOperations('ctr-1', { resourceOrigin: 'https://example.com' })).toBe(
      true,
    );
    const cases: [Exec, string, string?][] = [
      [
        () => Promise.resolve(result(ref('https://other.example/1.0/instances/ctr-1'))),
        'untrusted-origin',
        'https://example.com',
      ],
      [
        () => Promise.resolve(result(ref('https://example.com/1.0/instances/ctr-1'))),
        'untrusted-origin',
        'https://example.com\\',
      ],
      [() => Promise.resolve(result('not json')), 'invalid-response'],
      [() => Promise.reject(new Error('failed')), 'read-failed'],
      [() => Promise.resolve(result('', 1)), 'read-failed'],
      [() => Promise.resolve(result('', null, 'SIGTERM')), 'read-failed'],
      [
        () =>
          Promise.resolve(
            result(
              JSON.stringify([
                { status_code: 103, metadata: { entity_url: '/1.0/instances/ctr-1' } },
                {
                  status_code: 103,
                  metadata: { entity_url: '/1.0/instances/ctr-1?project=default;broken=1' },
                },
              ]),
            ),
          ),
        'invalid-resource',
      ],
    ];
    for (const [exec, reason, resourceOrigin] of cases) {
      const promise = make(exec).pendingOperations(
        'ctr-1',
        resourceOrigin ? { resourceOrigin } : undefined,
      );
      await expect(promise).rejects.toBeInstanceOf(LxdOperationObservationError);
      await expect(promise).rejects.toMatchObject({ reason });
    }
  });
  function driver(output: unknown) {
    const exec: Exec = () =>
      Promise.resolve({ exitCode: 0, signal: null, stdout: JSON.stringify(output), stderr: '' });
    return createLxdDriver({ project: 'default', exec, canStart: () => true });
  }

  it.each([
    [{ status_code: 103, metadata: { entity_url: '/1.0/instances/ctr-1' } }, true],
    [{ status_code: 103, metadata: { original_entity_url: '/1.0/containers/ctr-1' } }, true],
    [{ status_code: 103, resources: { instances: ['/1.0/instances/ctr-1'] } }, true],
    [{ status_code: 103, resources: { instances: ['/1.0/instances/ctr-1-extra'] } }, false],
    [{ status_code: 200, metadata: { entity_url: '/1.0/instances/ctr-1' } }, false],
  ])('matches exact resource paths', async (operation, expected) => {
    expect(await driver([operation]).pendingOperations('ctr-1')).toBe(expected);
  });

  it.each([{}, [{ status_code: '103' }], [{ status_code: 103, resources: { instances: 1 } }]])(
    'rejects malformed observations',
    async (output) => {
      await expect(driver(output).pendingOperations('ctr-1')).rejects.toThrow();
    },
  );
});

describe('operation URL target scope', () => {
  const output = (url: string): string =>
    JSON.stringify([{ status_code: 103, metadata: { entity_url: url } }]);
  it('ignores resource fields on completed operations', () => {
    const completed = JSON.stringify([
      { status_code: 200, metadata: { entity_url: 'https://example.com/1.0/instances/ctr-1' } },
    ]);
    expect(hasPendingOperation(completed, 'ctr-1', 'default')).toBe(false);
    const original = JSON.stringify([
      { status_code: 200, metadata: { original_entity_url: 'relative/path' } },
    ]);
    expect(hasPendingOperation(original, 'ctr-1', 'default')).toBe(false);
    const resources = JSON.stringify([
      { status_code: 200, resources: { instances: ['https://example.com/1.0/instances/ctr-1'] } },
    ]);
    expect(hasPendingOperation(resources, 'ctr-1', 'default')).toBe(false);
  });
  it('validates later active rows after a match', () => {
    expect(() =>
      hasPendingOperation(
        JSON.stringify([
          { status_code: 103, metadata: { entity_url: '/1.0/instances/ctr-1' } },
          { status_code: 103, resources: { instances: [42] } },
        ]),
        'ctr-1',
        'default',
      ),
    ).toThrow();
  });
  it('accepts absolute references only at the supplied origin', () => {
    expect(
      hasPendingOperation(output('https://example.com/1.0/instances/ctr-1'), 'ctr-1', 'default', {
        resourceOrigin: 'https://example.com',
      }),
    ).toBe(true);
    expect(() =>
      hasPendingOperation(output('https://other.example/1.0/instances/ctr-1'), 'ctr-1', 'default', {
        resourceOrigin: 'https://example.com',
      }),
    ).toThrow();
  });
  it.each([
    '/1.0/instances/ctr-1#fragment',
    '/1.0/instances/ctr-1?project=',
    'https://user@example.com/1.0/instances/ctr-1',
    '/1.0/instances/ctr-1?project=%zz',
    '/1.0/instances/ctr-1?project=%ff',
  ])('rejects unsafe reference %s', (url) => {
    expect(() =>
      hasPendingOperation(output(url), 'ctr-1', 'default', {
        resourceOrigin: 'https://example.com',
      }),
    ).toThrow(LxdOperationObservationError);
  });
  it('distinguishes projects and treats a missing project as default', () => {
    expect(
      hasPendingOperation(output('/1.0/instances/ctr-1?project=project-a'), 'ctr-1', 'project-a'),
    ).toBe(true);
    expect(
      hasPendingOperation(output('/1.0/instances/ctr-1?project=project-b'), 'ctr-1', 'project-a'),
    ).toBe(false);
    expect(hasPendingOperation(output('/1.0/instances/ctr-1'), 'ctr-1', 'project-a')).toBe(false);
    expect(hasPendingOperation(output('/1.0/instances/ctr-1'), 'ctr-1', 'default')).toBe(true);
  });
  it('matches encoded names and documented children without matching siblings', () => {
    expect(
      hasPendingOperation(
        output('/1.0/instances/ctr%2D1/backups/b1?project=project%2Da'),
        'ctr-1',
        'project-a',
      ),
    ).toBe(true);
    expect(
      hasPendingOperation(
        output('/1.0/containers/ctr-1/snapshots/s1?project=project-a'),
        'ctr-1',
        'project-a',
      ),
    ).toBe(true);
    expect(
      hasPendingOperation(
        output('/1.0/instances/ctr-1-extra/backups/b1?project=project-a'),
        'ctr-1',
        'project-a',
      ),
    ).toBe(false);
  });
  it('rejects ambiguous relative resource references', () => {
    expect(() => hasPendingOperation(output('1.0/instances/ctr-1'), 'ctr-1', 'default')).toThrow();
  });

  it.each([
    'https://example.com/1.0/instances/ctr-1',
    '/1.0/instances/other/../ctr-1',
    '/1.0/instances/other/%2e%2e/ctr-1',
    '/1.0/instances/ctr-1%2Fbackups/b1',
    '/1.0/instances/ctr-1?project=default&project=other',
  ])('rejects ambiguous URL %s', (url) => {
    expect(() => hasPendingOperation(output(url), 'ctr-1', 'default')).toThrow();
  });
});
