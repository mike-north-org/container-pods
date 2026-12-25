/** Synthetic provider contract cases for internal fixtures. */
import assert from 'node:assert/strict';
import type { ConformanceContext } from '../../src/conformance.js';
export type Scenario =
  | { kind: 'malformed-inventory' }
  | { kind: 'state'; state: 'running' | 'stopped' | 'frozen' | 'other' }
  | { kind: 'operation'; outcome: string }
  | { kind: 'graceful-stop-fails' };
// Synthetic cases use only these operations. Settings parser brands are
// intentionally distinct between the source tree and installed package.
type Context = Pick<ConformanceContext, 'name' | 'image' | 'timeoutSeconds'> & {
  driver: Pick<
    ConformanceContext['driver'],
    'get' | 'launch' | 'stop' | 'pendingOperations' | 'export'
  >;
  prepare?: (scenario: Scenario, name: string) => void | Promise<void>;
  forceStopAttempts?: () => number;
  isInjectedStopFailure?: (error: unknown) => boolean;
  archiveFailure?: {
    path: string;
    expectedBytes: string;
    read: () => Promise<string>;
    stagingEntries: () => Promise<readonly string[]>;
    failureReached: () => Promise<boolean>;
  };
};
async function prepare(context: Context, scenario: Scenario): Promise<void> {
  if (!context.prepare) throw new Error('Missing fixture');
  await context.prepare(scenario, context.name);
}
export const fabricatedConformance: readonly {
  id: string;
  title: string;
  fabricated: true;
  run(c: Context): Promise<void>;
}[] = [
  {
    id: 'C26',
    title: 'failed export preserves bytes and cleans staging',
    fabricated: true,
    async run(c) {
      if (!c.archiveFailure) throw new Error('Backend cannot prepare a failing export');
      const archive = c.archiveFailure;
      await assert.rejects(() => c.driver.export(c.name, archive.path));
      assert.equal(
        await archive.failureReached(),
        true,
        'Export did not reach the injected failure',
      );
      assert.equal(await archive.read(), archive.expectedBytes);
      assert.deepEqual(await archive.stagingEntries(), []);
    },
  },
  {
    id: 'C7',
    title: 'malformed inventory is rejected',
    fabricated: true,
    async run(c) {
      await prepare(c, { kind: 'malformed-inventory' });
      await assert.rejects(() => c.driver.get(c.name));
    },
  },
  {
    id: 'C14',
    title: 'unknown states retain their raw value',
    fabricated: true,
    async run(c) {
      await c.driver.launch(c.image, c.name);
      await prepare(c, { kind: 'state', state: 'other' });
      const result = await c.driver.get(c.name);
      assert.equal(result?.status, 'other');
      assert.equal(result.rawStatus, 'Unknown');
    },
  },
  {
    id: 'C15',
    title: 'pending operations match the exact place',
    fabricated: true,
    async run(c) {
      for (const [outcome, expected] of [
        ['pending', true],
        ['pending-resources', true],
        ['pending-container', true],
        ['pending-original', true],
        ['pending-sibling', false],
        ['completed', false],
        ['unrelated', false],
      ] as const) {
        await prepare(c, { kind: 'operation', outcome });
        assert.deepEqual(await c.driver.pendingOperations(c.name), {
          pending: expected,
          skipped: 0,
        });
      }
    },
  },
  {
    id: 'C19',
    title: 'graceful stop does not force after failure',
    fabricated: true,
    async run(c) {
      if (!c.forceStopAttempts) throw new Error('Backend cannot observe force-stop attempts');
      if (!c.isInjectedStopFailure)
        throw new Error('Backend cannot identify injected stop failure');
      await c.driver.launch(c.image, c.name);
      await prepare(c, { kind: 'graceful-stop-fails' });
      const before = c.forceStopAttempts();
      await assert.rejects(
        () => c.driver.stop(c.name, { timeoutSeconds: c.timeoutSeconds }),
        c.isInjectedStopFailure,
      );
      assert.equal(c.forceStopAttempts(), before);
      assert.equal((await c.driver.get(c.name))?.status, 'running');
    },
  },
];
