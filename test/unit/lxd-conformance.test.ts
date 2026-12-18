import { describe, it } from 'vitest';
import { podDriverConformance } from '../../src/conformance.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { FakeLxd } from '../support/fake-lxd.js';

describe('LXD driver conformance', () => {
  for (const testCase of podDriverConformance) {
    it(`${testCase.id}: ${testCase.title}`, async () => {
      const host = new FakeLxd();
      let commands = 0;
      const driver = createLxdDriver({ exec: host.exec, canStart: () => true });
      await testCase.run({
        driver,
        devices: driver,
        name: 'ctr-1',
        image: 'image-a',
        timeoutSeconds: 30,
        prepare: host.prepare,
        fenced: {
          driver: createLxdDriver({
            exec: (request) => {
              commands += 1;
              return host.exec(request);
            },
            canStart: () => false,
          }),
          commandCount: () => commands,
        },
      });
    });
  }
});
