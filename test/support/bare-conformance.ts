/** Exercise portable cases on a real host with independent disposable directories. */
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import type { BareDriverOptions } from '../../src/bare-driver.js';
import { conformanceSkipReason, podDriverConformance } from '../../src/conformance.js';
import type { ConformanceFeature } from '../../src/conformance.js';
import { createLocalExec } from '../../src/exec.js';
import type { PodDriver } from '../../src/pod-driver.js';

/** Run all live cases supported by these host-folder providers. */
export function runBareConformance(
  platform: NodeJS.Platform,
  create: (options: BareDriverOptions) => PodDriver,
): void {
  const features: readonly ConformanceFeature[] = [];
  const exec = createLocalExec();
  for (const testCase of podDriverConformance) {
    const reason = testCase.fabricated
      ? 'requires fabricated observations'
      : conformanceSkipReason(testCase, features);
    it.skipIf(process.platform !== platform || reason !== undefined)(
      `${testCase.id} ${testCase.title}${reason ? ` (${reason})` : ''}`,
      async () => {
        const directory = await mkdtemp(join(tmpdir(), 'bare-conformance-'));
        try {
          const root = join(directory, 'pods');
          const image = join(directory, 'image');
          await mkdir(root);
          await mkdir(image);
          const driver = create({ exec, root, startFence: () => true });
          let fencedCalls = 0;
          const fenced = create({
            exec: (request) => {
              fencedCalls++;
              return exec(request);
            },
            root,
            startFence: () => false,
          });
          await testCase.run({
            driver,
            image,
            name: 'work',
            timeoutSeconds: 10,
            fenced: { driver: fenced, commandCount: () => fencedCalls },
          });
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
    );
  }
}
