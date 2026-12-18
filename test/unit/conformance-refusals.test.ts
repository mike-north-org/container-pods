import { expect, it } from 'vitest';
import { podDriverConformance } from '../../src/conformance.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { FakeLxd } from '../support/fake-lxd.js';

it('detects a removal that stops a running instance before rejecting', async () => {
  const host = new FakeLxd();
  const original = createLxdDriver({ project: 'default', exec: host.exec, canStart: () => true });
  const driver = {
    ...original,
    async remove(name: string) {
      await original.forceStop(name);
      throw new Error('refused');
    },
  };
  const testCase = podDriverConformance.find((item) => item.id === 'C5');
  if (!testCase) throw new Error('Missing case');
  await expect(
    testCase.run({ driver, name: 'ctr-1', image: 'image-a', timeoutSeconds: 30 }),
  ).rejects.toThrow();
});

it('detects a force attempt even if a stop reports the injected failure', async () => {
  const host = new FakeLxd();
  const original = createLxdDriver({ project: 'default', exec: host.exec, canStart: () => true });
  const driver = {
    ...original,
    async stop(name: string) {
      try {
        await original.forceStop(name);
      } catch {
        /* Preserve the injected failure. */
      }
      throw new Error('stop timed out');
    },
  };
  const testCase = podDriverConformance.find((item) => item.id === 'C19');
  if (!testCase) throw new Error('Missing case');
  await expect(
    testCase.run({
      driver,
      name: 'ctr-1',
      image: 'image-a',
      timeoutSeconds: 30,
      prepare: host.prepare,
      forceStopAttempts: () => host.forceStopAttempts,
    }),
  ).rejects.toThrow();
});
