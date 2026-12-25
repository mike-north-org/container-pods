import { expect, it } from 'vitest';
import { conformanceSkipReason, podDriverConformance } from '../../src/conformance.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { createBareLinuxDriver } from '../../src/bare-driver.js';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { FakeLxd } from '../support/fake-lxd.js';
import { failureMessage } from '../../src/mutation-error.js';

it('offers unique runnable cases with stable neutral identifiers', () => {
  expect(podDriverConformance.length).toBeGreaterThanOrEqual(15);
  expect(podDriverConformance.some((testCase) => testCase.id === 'C25')).toBe(true);
  expect(podDriverConformance.some((testCase) => testCase.id === 'C26')).toBe(false);
  expect(new Set(podDriverConformance.map((testCase) => testCase.id)).size).toBe(
    podDriverConformance.length,
  );
  for (const testCase of podDriverConformance) {
    expect(testCase.id).toMatch(/^C\d+$/);
    expect(testCase.title.length).toBeGreaterThan(0);
    expect(typeof testCase.run).toBe('function');
  }
});

it('does not publish the synthetic mutation boundary case', () => {
  expect(podDriverConformance.some((item) => item.id === 'C31')).toBe(false);
});

it('publishes no cases requiring fabricated provider observations', () => {
  expect(
    podDriverConformance.filter((item) => ['C7', 'C14', 'C15', 'C19'].includes(item.id)),
  ).toEqual([]);
});

it.each(['lxd', 'bare'] as const)(
  'runs the shared outcome case at the %s write boundary',
  async (kind) => {
    const create = (exec: Exec, allowed = true) =>
      kind === 'lxd'
        ? createLxdDriver({ project: 'default', canStart: () => allowed, exec })
        : createBareLinuxDriver({
            python: '/python',
            root: '/pods',
            startFence: () => allowed,
            exec,
          });
    function fixture(mode: 'denied' | 'refusal' | 'lost') {
      let writes = 0;
      const host = new FakeLxd('default');
      const diagnostic = mode === 'refusal' ? 'provider refusal' : 'lost reply';
      const exec: Exec = (request: ExecRequest) => {
        if (kind === 'lxd' && !(request.command === 'curl' && request.args?.includes('PUT')))
          return host.exec(request);
        if (kind === 'lxd') expect(request.args).toContain('PUT');
        else expect(request.args?.[5]).toBe('stop');
        writes++;
        if (mode === 'lost') return Promise.reject(new Error(diagnostic));
        return Promise.resolve(
          kind === 'lxd'
            ? {
                exitCode: 22,
                signal: null,
                stdout: `HTTP/1.1 403 Forbidden\r\n\r\n${JSON.stringify({ type: 'error', error_code: 403, error: diagnostic })}`,
                stderr: diagnostic,
              }
            : { exitCode: 1, signal: null, stdout: 'lock-refused\n', stderr: '' },
        );
      };
      return {
        driver: create(exec, mode !== 'denied'),
        writes: () => writes,
        diagnostic: kind === 'bare' && mode === 'refusal' ? 'lock-refused' : diagnostic,
      };
    }
    const refused = fixture('denied');
    const providerRefusal = fixture('refusal');
    const lostReply = fixture('lost');
    await expect(refused.driver.start('pod')).rejects.toMatchObject({ outcome: 'not-applied' });
    expect(refused.writes()).toBe(0);
    for (const [item, outcome] of [
      [providerRefusal, 'failed'],
      [lostReply, 'indeterminate'],
    ] as const) {
      const error: unknown = await item.driver.forceStop('pod').catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ outcome });
      const detail = error as Error & { providerDiagnostic?: unknown };
      expect(failureMessage(detail.providerDiagnostic ?? detail.cause ?? detail.message)).toContain(
        item.diagnostic,
      );
      expect(item.writes()).toBe(1);
    }
  },
);

it('explains when a backend lacks an optional feature', () => {
  const pauseCase = podDriverConformance.find((item) => item.id === 'C6');
  if (!pauseCase) throw new Error('Missing case');
  expect(conformanceSkipReason(pauseCase, [])).toMatch(/pause/);
  expect(conformanceSkipReason(pauseCase, ['pause'])).toBeUndefined();
  const fenceCase = podDriverConformance.find((item) => item.id === 'C29');
  if (!fenceCase) throw new Error('Missing case');
  expect(conformanceSkipReason(fenceCase, [])).toMatch(/fenced-restart-resume/);
  expect(conformanceSkipReason(fenceCase, ['fenced-restart-resume'])).toBeUndefined();
  const basicFence = podDriverConformance.find((item) => item.id === 'C16');
  if (!basicFence) throw new Error('Missing case');
  expect(conformanceSkipReason(basicFence, [])).toBeUndefined();
  const sampleCase = podDriverConformance.find((item) => item.id === 'C13');
  if (!sampleCase) throw new Error('Missing case');
  expect(conformanceSkipReason(sampleCase, [])).toMatch(/counters/);
  expect(conformanceSkipReason(sampleCase, ['counters'])).toMatch(/pause/);
  expect(conformanceSkipReason(sampleCase, ['counters', 'pause'])).toBeUndefined();
  for (const id of ['C21', 'C22']) {
    const testCase = podDriverConformance.find((item) => item.id === id);
    if (!testCase) throw new Error('Missing case');
    expect(conformanceSkipReason(testCase, ['root-exec'])).toMatch(/runtime-tmpfs/);
  }
  const runtimePause = podDriverConformance.find((item) => item.id === 'C22');
  if (!runtimePause) throw new Error('Missing case');
  expect(conformanceSkipReason(runtimePause, ['root-exec', 'runtime-tmpfs'])).toMatch(/pause/);
  expect(
    conformanceSkipReason(runtimePause, ['root-exec', 'runtime-tmpfs', 'pause']),
  ).toBeUndefined();
});
