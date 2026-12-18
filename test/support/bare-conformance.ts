/** Exercise portable cases on a real host with independent disposable directories. */
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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
  const features: readonly ConformanceFeature[] = [
    'archive-failure-injection',
    'unsupported-apply-observation',
  ];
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
          const path = join(directory, 'backup.tar');
          const expectedBytes = 'existing archive';
          let commands = 0;
          let failureReached = false;
          const driver = create({
            exec: async (request) => {
              commands++;
              if (testCase.id === 'C26' && request.command.endsWith('tar')) {
                const fileFlag = request.args?.indexOf('-f') ?? -1;
                const destination = fileFlag < 0 ? undefined : request.args?.[fileFlag + 1];
                if (!destination || destination === path) throw new Error('Missing archive stage');
                await writeFile(destination, 'partial archive');
                failureReached = true;
                return {
                  exitCode: 1,
                  signal: null,
                  stderr: 'injected archive failure',
                  stdout: '',
                };
              }
              return exec(request);
            },
            node: process.execPath,
            root,
            startFence: () => true,
          });
          if (testCase.id === 'C26') {
            await driver.create(image, 'work');
            await writeFile(path, expectedBytes);
          }
          let fencedCalls = 0;
          const fenced = create({
            node: process.execPath,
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
            unsupportedApply: { key: 'unknown', writes: () => commands },
            archiveFailure: {
              path,
              expectedBytes,
              read: () => readFile(path, 'utf8'),
              stagingEntries: async () =>
                (await readdir(directory)).filter((entry) => entry.startsWith('.container-pods-')),
              failureReached: () => Promise.resolve(failureReached),
            },
          });
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
    );
  }
}
