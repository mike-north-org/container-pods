/** Exercise portable cases on a real host with independent disposable directories. */
import { access, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { bareTestPython } from './bare-python.js';
import { injectBareSource } from './bare-injection.js';
import type { BareDriverOptions } from '../../src/bare-driver.js';
import { conformanceSkipReason, podDriverConformance } from '../../src/conformance.js';
import type { ConformanceFeature } from '../../src/conformance.js';
import { createLocalExec } from '../../src/exec.js';
import type { PodDriver } from '../../src/pod-driver.js';
import { fabricatedConformance } from './fabricated-conformance.js';

/** Run all live cases supported by these host-folder providers. */
export function runBareConformance(
  platform: NodeJS.Platform,
  create: (options: BareDriverOptions) => PodDriver,
): void {
  const features: readonly ConformanceFeature[] = [
    'identity',
    'unsupported-apply-observation',
    'live-process-after-stop',
  ];
  const exec = createLocalExec();
  for (const testCase of [
    ...podDriverConformance,
    ...fabricatedConformance.filter((item) => item.id === 'C26'),
  ]) {
    const reason = conformanceSkipReason(testCase, features);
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
              if (testCase.id === 'C26' && request.args?.[5] === 'export') {
                const result = await exec(
                  injectBareSource(
                    request,
                    '            create_archive(payload)',
                    [
                      '            with open(payload, "wb") as partial:',
                      '                partial.write(b"partial archive")',
                      '            raise OSError("injected archive failure")',
                    ].join('\n'),
                  ),
                );
                failureReached = result.stderr.includes('injected archive failure');
                return result;
              }
              return exec(request);
            },
            python: bareTestPython(),
            root,
            startFence: () => true,
          });
          if (testCase.id === 'C26') {
            await driver.create(image, 'work');
            await writeFile(path, expectedBytes);
          }
          let fencedCalls = 0;
          const fenced = create({
            python: bareTestPython(),
            exec: (request) => {
              fencedCalls++;
              return exec(request);
            },
            root,
            startFence: () => false,
          });
          await testCase.run({
            driver,
            holdGuest: async () => {
              const ready = join(directory, 'guest-ready');
              const release = join(directory, 'guest-release');
              const running = driver.exec('work', [
                bareTestPython(),
                '-c',
                'import os,sys,time; open(sys.argv[1], "w").close();\nwhile not os.path.exists(sys.argv[2]): time.sleep(0.05)',
                ready,
                release,
              ]);
              const guest = { exited: false };
              void running.then(
                () => {
                  guest.exited = true;
                },
                () => {
                  guest.exited = true;
                },
              );
              const deadline = Date.now() + 10_000;
              for (;;) {
                try {
                  await access(ready);
                  break;
                } catch {
                  if (guest.exited) throw new Error('Guest exited before reporting readiness');
                  if (Date.now() >= deadline) {
                    await writeFile(release, '');
                    throw new Error('Guest did not report readiness');
                  }
                  await new Promise((resolve) => setTimeout(resolve, 50));
                }
              }
              return async () => {
                await writeFile(release, '');
                await running;
              };
            },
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
