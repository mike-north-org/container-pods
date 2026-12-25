import { describe, it } from 'vitest';
import {
  conformanceSkipReason,
  podDriverConformance,
  type ConformanceFeature,
} from '../../src/conformance.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { FakeLxd } from '../support/fake-lxd.js';
import { fabricatedConformance } from '../support/fabricated-conformance.js';
import { createLocalExec, type Exec } from '../../src/exec.js';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { failingExportProgram } from '../support/archive-fixture.js';

describe('LXD driver conformance', () => {
  const features: ConformanceFeature[] = [
    'archive-failure-injection',
    'unsupported-apply-observation',
    'identity',
    'counters',
    'tun',
    'root-exec',
    'ipv4',
    'pause',
    'runtime-tmpfs',
    'fenced-restart-resume',
  ];
  for (const testCase of [...podDriverConformance, ...fabricatedConformance]) {
    const reason = conformanceSkipReason(testCase, features);
    it.skipIf(reason !== undefined)(
      `${testCase.id}: ${testCase.title}${reason ? ` (skip: ${reason})` : ''}`,
      async () => {
        const host = new FakeLxd('conformance-test');
        let commands = 0;
        let applyCommands = 0;
        let directory: string | undefined;
        let archiveFailure:
          | {
              path: string;
              expectedBytes: string;
              read: () => Promise<string>;
              stagingEntries: () => Promise<string[]>;
              failureReached: () => Promise<boolean>;
            }
          | undefined;
        let exec: Exec = (request) => {
          applyCommands += 1;
          return host.exec(request);
        };
        if (testCase.id === 'C26') {
          directory = await mkdtemp(join(tmpdir(), 'container-pods-test-'));
          const root = directory;
          const parent = join(root, 'literal\n');
          await mkdir(parent);
          const path = join(parent, 'archive');
          await writeFile(path, 'original');
          await writeFile(join(root, 'lxc'), failingExportProgram, { mode: 0o755 });
          const local = createLocalExec();
          exec = (request) =>
            request.command === 'sh'
              ? local({ ...request, env: { PATH: `${root}:/usr/bin:/bin` } })
              : host.exec(request);
          archiveFailure = {
            path,
            expectedBytes: 'original',
            read: () => readFile(path, 'utf8'),
            failureReached: async () => (await readFile(join(root, 'called'), 'utf8')) === 'called',
            async stagingEntries() {
              if ((await readFile(join(root, 'called'), 'utf8')) !== 'called')
                throw new Error('Export did not run');
              return (await readdir(parent)).filter((entry) =>
                entry.startsWith('.container-pods-export.'),
              );
            },
          };
        }
        const driver = createLxdDriver({
          project: 'conformance-test',
          exec,
          canStart: () => true,
        });
        try {
          await testCase.run({
            driver,
            devices: { ...driver, device: 'eth0' },
            name: 'ctr-1',
            image: 'image-a',
            timeoutSeconds: 30,
            prepare: host.prepare,
            unsupportedApply: { key: 'unknown', writes: () => applyCommands },
            forceStopAttempts: () => host.forceStopAttempts,
            isInjectedStopFailure: (error) =>
              error instanceof Error &&
              String(
                (error as Error & { providerDiagnostic?: unknown }).providerDiagnostic,
              ).includes('stop timed out'),
            ...(archiveFailure ? { archiveFailure } : {}),
            fenced: {
              driver: createLxdDriver({
                project: 'conformance-test',
                exec: (request) => {
                  commands += 1;
                  return host.exec(request);
                },
                canStart: () => false,
              }),
              commandCount: () => commands,
            },
          });
        } finally {
          if (directory) await rm(directory, { recursive: true, force: true });
        }
      },
    );
  }
});
