import { expect, it } from 'vitest';
import { podDriverConformance } from '../../src/conformance.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { FakeLxd } from '../support/fake-lxd.js';
import { fabricatedConformance } from '../support/fabricated-conformance.js';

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
  const testCase = fabricatedConformance.find((item) => item.id === 'C19');
  if (!testCase) throw new Error('Missing case');
  await expect(
    testCase.run({
      driver,
      name: 'ctr-1',
      image: 'image-a',
      timeoutSeconds: 30,
      prepare: host.prepare,
      forceStopAttempts: () => host.forceStopAttempts,
      isInjectedStopFailure: (error) =>
        error instanceof Error && error.message.includes('stop timed out'),
    }),
  ).rejects.toThrow();
});

it('uses the backend identity for an injected stop failure', async () => {
  const host = new FakeLxd();
  const original = createLxdDriver({ project: 'default', exec: host.exec, canStart: () => true });
  const token = new Error('backend-specific failure');
  const driver = {
    ...original,
    async stop(name: string, settings: { timeoutSeconds: number }) {
      try {
        await original.stop(name, settings);
      } catch {
        throw token;
      }
    },
  };
  const testCase = fabricatedConformance.find((item) => item.id === 'C19');
  if (!testCase) throw new Error('Missing case');
  await expect(
    testCase.run({
      driver,
      name: 'ctr-1',
      image: 'image-a',
      timeoutSeconds: 30,
      prepare: host.prepare,
      forceStopAttempts: () => host.forceStopAttempts,
      isInjectedStopFailure: (error) => error === token,
    }),
  ).resolves.toBeUndefined();
});

it('rejects an export failure that never reached the injected failure', async () => {
  const host = new FakeLxd();
  const original = createLxdDriver({ project: 'default', exec: host.exec, canStart: () => true });
  const driver = { ...original, export: () => Promise.reject(new Error('unrelated')) };
  const testCase = fabricatedConformance.find((item) => item.id === 'C26');
  if (!testCase) throw new Error('Missing case');
  await expect(
    testCase.run({
      driver,
      name: 'ctr-1',
      image: 'image-a',
      timeoutSeconds: 30,
      archiveFailure: {
        path: '/tmp/archive',
        expectedBytes: 'original',
        read: () => Promise.resolve('original'),
        stagingEntries: () => Promise.resolve([]),
        failureReached: () => Promise.resolve(false),
      },
    }),
  ).rejects.toThrow();
});

it('detects a pin that disappears across restart even if the address remains', async () => {
  const host = new FakeLxd();
  const driver = createLxdDriver({ project: 'default', exec: host.exec, canStart: () => true });
  let reads = 0;
  const testCase = podDriverConformance.find((item) => item.id === 'C17');
  if (!testCase) throw new Error('Missing case');
  await expect(
    testCase.run({
      driver,
      name: 'ctr-1',
      image: 'image-a',
      timeoutSeconds: 1,
      devices: {
        ...driver,
        device: 'eth0',
        getPinnedIPv4: () => Promise.resolve(++reads === 1 ? '203.0.113.7' : ''),
      },
    }),
  ).rejects.toThrow();
});
