/** Run portable cases against LXD; fabricated observations are unit-only. */
import { randomBytes } from 'node:crypto';
import { afterAll, describe, it } from 'vitest';
import { podDriverConformance } from '../../src/conformance.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { createLocalExec } from '../../src/exec.js';

const exec = createLocalExec();
const driver = createLxdDriver({ exec, canStart: () => true });
const prefix = `ctp-conformance-${randomBytes(4).toString('hex')}`;
const image = process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04';

describe('LXD driver conformance', () => {
  afterAll(async () => {
    const result = await exec({ command: 'lxc', args: ['list', '--format', 'json'] });
    if (result.exitCode !== 0) throw new Error(`Cleanup inventory failed: ${result.stderr}`);
    const entries: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(entries)) throw new Error('Invalid cleanup inventory');
    for (const entry of entries as unknown[]) {
      if (
        typeof entry !== 'object' ||
        entry === null ||
        !('name' in entry) ||
        typeof entry.name !== 'string'
      ) {
        throw new Error('Invalid cleanup instance');
      }
      if (entry.name.startsWith(`${prefix}-`)) await driver.forceRemove(entry.name);
    }
  });

  for (const testCase of podDriverConformance) {
    it.skipIf(testCase.fabricated === true)(`${testCase.id}: ${testCase.title}`, async () => {
      let commands = 0;
      await testCase.run({
        driver,
        devices: driver,
        name: `${prefix}-${testCase.id.toLowerCase()}`,
        image,
        timeoutSeconds: 60,
        fenced: {
          driver: createLxdDriver({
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
    });
  }
});
