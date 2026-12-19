/** Run portable cases against LXD; fabricated observations are unit-only. */
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PodReplacedError } from '../../src/pod-driver.js';
import {
  conformanceSkipReason,
  podDriverConformance,
  type ConformanceFeature,
} from '../../src/conformance.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { createLocalExec } from '../../src/exec.js';
import { cleanupNames, CreationTracker, removeIfPresent } from '../support/cleanup.js';

const exec = createLocalExec();
const baseDriver = createLxdDriver({ project: 'default', exec, canStart: () => true });
const tracker = new CreationTracker();
const driver = {
  ...baseDriver,
  launch: (image: string, name: string) => tracker.track(() => baseDriver.launch(image, name)),
  create: (image: string, name: string) => tracker.track(() => baseDriver.create(image, name)),
};
const prefix = `ctp-conformance-${randomBytes(4).toString('hex')}`;
const image = process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04';
const features: ConformanceFeature[] = [
  'identity',
  'counters',
  'tun',
  'root-exec',
  'ipv4',
  'pause',
  'runtime-tmpfs',
  'fenced-restart-resume',
];
const names = new Set<string>();

describe('LXD driver conformance', () => {
  it('refuses an old identity after export, removal and import', async () => {
    const name = `${prefix}-restore`;
    names.add(name);
    const directory = await mkdtemp(join(tmpdir(), 'ctp-identity-'));
    try {
      const archive = join(directory, 'pod.tar.gz');
      await driver.create(image, name);
      const old = (await driver.get(name))?.instanceId;
      if (!old) throw new Error('Missing initial volume identity');
      await driver.export(name, archive);
      await driver.remove(name);
      await tracker.track(() => driver.import(archive, name, 'default'));
      const restored = (await driver.get(name))?.instanceId;
      expect(restored).toBeTruthy();
      expect(restored).not.toBe(old);
      await expect(driver.forceRemove(name, { expectedInstanceId: old })).rejects.toBeInstanceOf(
        PodReplacedError,
      );
      expect((await driver.get(name))?.instanceId).toBe(restored);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  afterAll(async () => {
    await tracker.settle();
    await cleanupNames(names, async (name) => {
      await removeIfPresent(
        name,
        async (item) => (await driver.get(item)) !== undefined,
        (item) => driver.forceRemove(item),
      );
    });
  });

  for (const testCase of podDriverConformance) {
    const reason = testCase.fabricated
      ? 'requires fabricated observations'
      : conformanceSkipReason(testCase, features);
    it.skipIf(reason !== undefined)(
      `${testCase.id}: ${testCase.title}${reason ? ` (skip: ${reason})` : ''}`,
      async () => {
        let commands = 0;
        const name = `${prefix}-${testCase.id.toLowerCase()}`;
        names.add(name);
        names.add(`${name}-sibling`);
        await testCase.run({
          driver,
          devices: { ...driver, device: 'eth0' },
          name,
          image,
          timeoutSeconds: 60,
          fenced: {
            driver: createLxdDriver({
              project: 'default',
              exec: (request) => {
                commands += 1;
                return exec(request);
              },
              canStart: () => false,
            }),
            commandCount: () => commands,
          },
          async prepare(scenario, name) {
            if (scenario.kind !== 'state' || scenario.state === 'other') {
              throw new Error(`Real LXD cannot prepare ${scenario.kind}`);
            }
            if (scenario.state === 'stopped') await driver.stop(name, { timeoutSeconds: 60 });
            else if (scenario.state === 'frozen') await driver.pause(name);
            else await driver.start(name);
          },
        });
      },
    );
  }
});
