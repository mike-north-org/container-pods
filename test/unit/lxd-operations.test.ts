import { describe, expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { Exec } from '../../src/exec.js';
import { hasPendingOperation } from '../../src/lxd/operations.js';
import { LxdOperationObservationError } from '../../src/index.js';

describe('pending LXD operations', () => {
  it('examines references when the status code is null', () => {
    const rows = JSON.stringify([
      { status_code: null, metadata: { entity_url: '/1.0/instances/ctr-1' } },
    ]);
    expect(hasPendingOperation(rows, 'ctr-1', 'default')).toEqual({ pending: true, skipped: 0 });
  });
  it('keeps valid rows and reports invalid rows while accepting null status codes', async () => {
    const rows = [
      { status_code: null },
      { status_code: 'invalid' },
      { status_code: 103, metadata: { entity_url: '/1.0/instances/ctr-1' } },
    ];
    const exec: Exec = () =>
      Promise.resolve({ exitCode: 0, signal: null, stdout: JSON.stringify(rows), stderr: '' });
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
    expect(await driver.pendingOperations('ctr-1')).toEqual({ pending: true, skipped: 1 });
  });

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
    expect(
      await same.pendingOperations('ctr-1', { resourceOrigin: 'https://example.com' }),
    ).toEqual({ pending: true, skipped: 0 });
    const cases: [Exec, string, string?][] = [
      [
        () => Promise.resolve(result(ref('https://example.com/1.0/instances/ctr-1'))),
        'untrusted-origin',
        'https://example.com\\',
      ],
      [() => Promise.resolve(result('not json')), 'invalid-response'],
      [() => Promise.reject(new Error('failed')), 'read-failed'],
      [() => Promise.resolve(result('', 1)), 'read-failed'],
      [() => Promise.resolve(result('', null, 'SIGTERM')), 'read-failed'],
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
    expect(await driver([operation]).pendingOperations('ctr-1')).toEqual({
      pending: expected,
      skipped: 0,
    });
  });

  it('rejects a malformed list', async () => {
    await expect(driver({}).pendingOperations('ctr-1')).rejects.toThrow();
  });
  it.each([[{ status_code: '103' }], [{ status_code: 103, resources: { instances: 1 } }]])(
    'counts malformed rows',
    async (output) => {
      await expect(driver([output]).pendingOperations('ctr-1')).resolves.toEqual({
        pending: false,
        skipped: 1,
      });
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
    expect(hasPendingOperation(completed, 'ctr-1', 'default')).toEqual({
      pending: false,
      skipped: 0,
    });
    const original = JSON.stringify([
      { status_code: 200, metadata: { original_entity_url: 'relative/path' } },
    ]);
    expect(hasPendingOperation(original, 'ctr-1', 'default')).toEqual({
      pending: false,
      skipped: 0,
    });
    const resources = JSON.stringify([
      { status_code: 200, resources: { instances: ['https://example.com/1.0/instances/ctr-1'] } },
    ]);
    expect(hasPendingOperation(resources, 'ctr-1', 'default')).toEqual({
      pending: false,
      skipped: 0,
    });
  });
  it('validates later active rows after a match', () => {
    expect(
      hasPendingOperation(
        JSON.stringify([
          { status_code: 103, metadata: { entity_url: '/1.0/instances/ctr-1' } },
          { status_code: 103, resources: { instances: [42] } },
        ]),
        'ctr-1',
        'default',
      ),
    ).toEqual({ pending: true, skipped: 1 });
  });
  it('accepts absolute references only at the supplied origin', () => {
    expect(
      hasPendingOperation(output('https://example.com/1.0/instances/ctr-1'), 'ctr-1', 'default', {
        resourceOrigin: 'https://example.com',
      }),
    ).toEqual({ pending: true, skipped: 0 });
    expect(
      hasPendingOperation(output('https://other.example/1.0/instances/ctr-1'), 'ctr-1', 'default', {
        resourceOrigin: 'https://example.com',
      }),
    ).toEqual({ pending: false, skipped: 1 });
  });
  it.each([
    '/1.0/instances/ctr-1#fragment',
    '/1.0/instances/ctr-1?project=',
    'https://user@example.com/1.0/instances/ctr-1',
    '/1.0/instances/ctr-1?project=%zz',
    '/1.0/instances/ctr-1?project=%ff',
  ])('rejects unsafe reference %s', (url) => {
    expect(
      hasPendingOperation(output(url), 'ctr-1', 'default', {
        resourceOrigin: 'https://example.com',
      }),
    ).toEqual({ pending: false, skipped: 1 });
  });
  it('distinguishes projects and treats a missing project as default', () => {
    expect(
      hasPendingOperation(output('/1.0/instances/ctr-1?project=project-a'), 'ctr-1', 'project-a'),
    ).toEqual({ pending: true, skipped: 0 });
    expect(
      hasPendingOperation(output('/1.0/instances/ctr-1?project=project-b'), 'ctr-1', 'project-a'),
    ).toEqual({ pending: false, skipped: 0 });
    expect(hasPendingOperation(output('/1.0/instances/ctr-1'), 'ctr-1', 'project-a')).toEqual({
      pending: false,
      skipped: 0,
    });
    expect(hasPendingOperation(output('/1.0/instances/ctr-1'), 'ctr-1', 'default')).toEqual({
      pending: true,
      skipped: 0,
    });
  });
  it('matches encoded names and documented children without matching siblings', () => {
    expect(
      hasPendingOperation(
        output('/1.0/instances/ctr%2D1/backups/b1?project=project%2Da'),
        'ctr-1',
        'project-a',
      ),
    ).toEqual({ pending: true, skipped: 0 });
    expect(
      hasPendingOperation(
        output('/1.0/containers/ctr-1/snapshots/s1?project=project-a'),
        'ctr-1',
        'project-a',
      ),
    ).toEqual({ pending: true, skipped: 0 });
    expect(
      hasPendingOperation(
        output('/1.0/instances/ctr-1-extra/backups/b1?project=project-a'),
        'ctr-1',
        'project-a',
      ),
    ).toEqual({ pending: false, skipped: 0 });
  });
  it('rejects ambiguous relative resource references', () => {
    expect(hasPendingOperation(output('1.0/instances/ctr-1'), 'ctr-1', 'default')).toEqual({
      pending: false,
      skipped: 1,
    });
  });

  it.each([
    'https://example.com/1.0/instances/ctr-1',
    '/1.0/instances/other/../ctr-1',
    '/1.0/instances/other/%2e%2e/ctr-1',
    '/1.0/instances/ctr-1%2Fbackups/b1',
    '/1.0/instances/ctr-1?project=default&project=other',
  ])('rejects ambiguous URL %s', (url) => {
    expect(hasPendingOperation(output(url), 'ctr-1', 'default')).toEqual({
      pending: false,
      skipped: 1,
    });
  });
});
