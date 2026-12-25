/** Portable contract cases for pod driver implementations and their test backends. */
import assert from 'node:assert/strict';
import { PodReplacedError, StartRefusedError, type PodDriver } from './pod-driver.js';
import { isApplyResultForRequest, parseApplyRequest } from './settings.js';
import { failureMessage } from './mutation-error.js';

/** Optional provider and image capabilities needed by selected cases. @public */
export type ConformanceFeature =
  | 'identity'
  | 'counters'
  | 'tun'
  | 'root-exec'
  | 'ipv4'
  | 'pause'
  | 'runtime-tmpfs'
  | 'fenced-restart-resume'
  | 'archive-failure-injection'
  | 'unsupported-apply-observation'
  | 'mutation-outcomes'
  | 'live-process-after-stop';

/** Test conditions that cannot be arranged by the driver under test alone. @public */
export type ConformanceScenario =
  | { readonly kind: 'state'; readonly state: 'running' | 'stopped' | 'frozen' | 'other' }
  | { readonly kind: 'malformed-inventory' }
  | { readonly kind: 'graceful-stop-fails' }
  | { readonly kind: 'operation'; readonly outcome: string };

/** Dependencies supplied by a backend for an independent test case. @public */
export interface ConformanceContext {
  /** Start a guest and return a release function once it is known to be alive. */
  readonly holdGuest?: () => Promise<() => Promise<void>>;
  /** Independent drivers with failures injected at the named stop boundary. */
  readonly mutationOutcomes?: {
    /** Driver and write count for a local refusal. */
    readonly refused: { readonly driver: PodDriver; readonly writes: () => number };
    /** Driver and evidence for a provider refusal. */
    readonly providerRefusal: {
      /** Driver with the refusal injected. */
      readonly driver: PodDriver;
      /** Number of provider writes observed. */
      readonly writes: () => number;
      /** Diagnostic expected in the resulting error. */
      readonly diagnostic: string;
    };
    /** Driver and evidence for a lost provider reply. */
    readonly lostReply: {
      /** Driver with the lost reply injected. */
      readonly driver: PodDriver;
      /** Number of provider writes observed. */
      readonly writes: () => number;
      /** Diagnostic expected in the resulting error. */
      readonly diagnostic: string;
    };
  };
  /** Count backend writes for an extension known to be unsupported. */
  readonly unsupportedApply?: { readonly key: string; readonly writes: () => number };
  /** Driver under test. */
  readonly driver: PodDriver;
  /** Fresh name reserved for the case. */
  readonly name: string;
  /** Image suitable for this backend. */
  readonly image: string;
  /** Caller-selected graceful stop timeout. */
  readonly timeoutSeconds: number;
  /** Arrange a scenario, or throw clearly if it cannot be prepared. */
  readonly prepare?: (scenario: ConformanceScenario, name: string) => void | Promise<void>;
  /** A driver whose start fence always refuses, with a count of executor calls. */
  readonly fenced?: { readonly driver: PodDriver; readonly commandCount: () => number };
  /** Count force attempts when simulating a failed graceful stop. */
  readonly forceStopAttempts?: () => number;
  /** Identify the failure deliberately injected into a graceful stop. */
  readonly isInjectedStopFailure?: (error: unknown) => boolean;
  /** A prepared archive destination and observations for a failed export. */
  readonly archiveFailure?: {
    /** Prepared archive destination. */
    readonly path: string;
    /** Original destination bytes expected after failure. */
    readonly expectedBytes: string;
    /** Read the destination after the attempted export. */
    readonly read: () => Promise<string>;
    /** List staging entries after the attempted export. */
    readonly stagingEntries: () => Promise<readonly string[]>;
    /** Establish that the injected failure was reached. */
    readonly failureReached: () => Promise<boolean>;
  };
  /** Provider-specific network and device operations, when supported. */
  readonly devices?: {
    /** Provider device name selected for the case. */
    readonly device: string;
    /** Configure the selected IPv4 address. */
    readonly pinIPv4: (
      name: string,
      settings: { device: string; address: string },
    ) => Promise<void>;
    /** Observe the configured IPv4 address. */
    readonly getPinnedIPv4: (name: string, device: string) => Promise<string>;
    /** Add a TUN device to the named pod. */
    readonly addTunDevice: (name: string) => Promise<void>;
    /** List device names on the pod. */
    readonly listDevices: (name: string) => Promise<string[]>;
  };
}

/** A runner-independent contract case, using node assertions. @public */
export interface ConformanceCase {
  /** Stable case identifier. */
  readonly id: string;
  /** Human-readable contract. */
  readonly title: string;
  /** True when the case requires fabricated backend observations. */
  readonly fabricated?: boolean;
  /** Features a backend must declare before this case is run. */
  readonly requires?: readonly ConformanceFeature[];
  /** Execute the case with a fresh name. */
  readonly run: (context: ConformanceContext) => Promise<void>;
}

/** Explain an unavailable prerequisite, or return undefined when supported. @public */
export function conformanceSkipReason(
  testCase: ConformanceCase,
  features: readonly ConformanceFeature[],
): string | undefined {
  const missing = (testCase.requires ?? []).filter((feature) => !features.includes(feature));
  return missing.length ? `Backend does not declare: ${missing.join(', ')}` : undefined;
}

async function prepare(context: ConformanceContext, scenario: ConformanceScenario): Promise<void> {
  if (!context.prepare) throw new Error(`Backend cannot prepare ${scenario.kind}`);
  await context.prepare(scenario, context.name);
}

/** Contract cases usable from any JavaScript test runner. @public */
export const podDriverConformance: readonly ConformanceCase[] = [
  {
    id: 'C32',
    title: 'ordinary removal refuses a live guest after stop',
    requires: ['live-process-after-stop'],
    async run(c) {
      assert.ok(c.holdGuest);
      await c.driver.launch(c.image, c.name);
      const release = await c.holdGuest();
      try {
        await c.driver.stop(c.name, { timeoutSeconds: c.timeoutSeconds });
        const observation = (await c.driver.get(c.name))?.drain;
        assert.equal(observation?.status, 'not-drained');
        assert.ok(observation.pids.length > 0);
        await assert.rejects(() => c.driver.remove(c.name), {
          name: 'BareDrainRefusedError',
          outcome: 'not-applied',
        });
        assert.ok(await c.driver.get(c.name));
      } finally {
        await release();
      }
      await c.driver.remove(c.name);
    },
  },
  {
    id: 'C31',
    title: 'classifies failures at the mutation boundary',
    fabricated: true,
    requires: ['mutation-outcomes'],
    async run(c) {
      const fixture = c.mutationOutcomes;
      assert.ok(fixture);
      const deniedBefore = fixture.refused.writes();
      await assert.rejects(fixture.refused.driver.start(c.name), { outcome: 'not-applied' });
      assert.equal(fixture.refused.writes(), deniedBefore);
      for (const [item, outcome] of [
        [fixture.providerRefusal, 'failed'],
        [fixture.lostReply, 'indeterminate'],
      ] as const) {
        const before = item.writes();
        await assert.rejects(item.driver.forceStop(c.name), (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal((error as Error & { outcome?: string }).outcome, outcome);
          const detail =
            (error as Error & { providerDiagnostic?: unknown }).providerDiagnostic ??
            error.cause ??
            error.message;
          assert.ok(failureMessage(detail).includes(item.diagnostic));
          return true;
        });
        assert.equal(item.writes(), before + 1);
      }
    },
  },
  {
    id: 'C30',
    requires: ['identity'],
    title: 'stale lifecycle expectations never alter a replacement',
    async run(c) {
      await c.driver.create(c.image, c.name);
      const first = (await c.driver.get(c.name))?.instanceId;
      assert.ok(first);
      await c.driver.start(c.name, { expectedInstanceId: first });
      await c.driver.stop(c.name, { timeoutSeconds: c.timeoutSeconds, expectedInstanceId: first });
      assert.equal((await c.driver.get(c.name))?.instanceId, first);
      await c.driver.remove(c.name, { expectedInstanceId: first });
      await c.driver.create(c.image, c.name);
      const second = (await c.driver.get(c.name))?.instanceId;
      assert.ok(second);
      assert.notEqual(second, first);
      const options = { expectedInstanceId: first };
      const calls = [
        () => c.driver.start(c.name, options),
        () => c.driver.stop(c.name, { timeoutSeconds: c.timeoutSeconds, ...options }),
        () => c.driver.forceStop(c.name, options),
        () => c.driver.restart(c.name, options),
        () => c.driver.pause(c.name, options),
        () => c.driver.resume(c.name, options),
        () => c.driver.remove(c.name, options),
        () => c.driver.forceRemove(c.name, options),
      ];
      for (const call of calls) await assert.rejects(call, PodReplacedError);
      assert.equal((await c.driver.get(c.name))?.instanceId, second);
      assert.equal((await c.driver.get(c.name))?.status, 'stopped');
    },
  },
  {
    id: 'C27',
    title: 'apply covers set and clear but not leave',
    async run(c) {
      await c.driver.launch(c.image, c.name);
      const request = parseApplyRequest({
        memoryMax: { action: 'clear' },
        cpuWeight: { action: 'set', value: 100 },
        nice: { action: 'leave' },
      });
      if (!request.ok) throw new Error(request.error);
      const result = await c.driver.apply(c.name, request.value);
      assert.equal(isApplyResultForRequest(result, request.value), true);
    },
  },
  {
    id: 'C28',
    title: 'unsupported extension does not write',
    requires: ['unsupported-apply-observation'],
    async run(c) {
      if (!c.unsupportedApply) throw new Error('Backend cannot observe unsupported writes');
      await c.driver.launch(c.image, c.name);
      const request = parseApplyRequest({
        extensions: { [c.unsupportedApply.key]: { action: 'set', value: true } },
      });
      if (!request.ok) throw new Error(request.error);
      const before = c.unsupportedApply.writes();
      const result = await c.driver.apply(c.name, request.value);
      assert.equal(result.extensions?.[c.unsupportedApply.key]?.status, 'unsupported');
      assert.equal(c.unsupportedApply.writes(), before);
    },
  },
  {
    id: 'C1',
    title: 'launch preserves identity',
    async run(c) {
      assert.equal(await c.driver.get(c.name), undefined);
      await c.driver.launch(c.image, c.name);
      assert.equal((await c.driver.get(c.name))?.name, c.name);
      assert.equal((await c.driver.get(c.name))?.status, 'running');
    },
  },
  {
    id: 'C2',
    title: 'metadata survives restart',
    async run(c) {
      await c.driver.launch(c.image, c.name);
      const value = 'spaces = and\nnewline';
      await c.driver.setMetadata(c.name, { 'user.example.label': value });
      await c.driver.restart(c.name);
      assert.equal((await c.driver.get(c.name))?.metadata['user.example.label'], value);
    },
  },
  {
    id: 'C3',
    title: 'graceful stop and start',
    async run(c) {
      await c.driver.launch(c.image, c.name);
      await c.driver.stop(c.name, { timeoutSeconds: c.timeoutSeconds });
      assert.equal((await c.driver.get(c.name))?.status, 'stopped');
      await c.driver.start(c.name);
      assert.equal((await c.driver.get(c.name))?.status, 'running');
    },
  },
  {
    id: 'C4',
    title: 'resume refuses a stopped place',
    async run(c) {
      await c.driver.create(c.image, c.name);
      await assert.rejects(() => c.driver.resume(c.name));
      assert.equal((await c.driver.get(c.name))?.status, 'stopped');
    },
  },
  {
    id: 'C5',
    title: 'remove refuses a running place',
    async run(c) {
      await c.driver.launch(c.image, c.name);
      const before = await c.driver.get(c.name);
      assert.equal(before?.status, 'running');
      await assert.rejects(() => c.driver.remove(c.name));
      const after = await c.driver.get(c.name);
      assert.equal(after?.status, 'running');
      if (before.instanceId !== undefined) assert.equal(after.instanceId, before.instanceId);
      await c.driver.forceRemove(c.name);
      assert.equal(await c.driver.get(c.name), undefined);
    },
  },
  {
    id: 'C6',
    requires: ['pause'],
    title: 'pause and resume preserve the running place',
    async run(c) {
      await c.driver.launch(c.image, c.name);
      await c.driver.pause(c.name);
      assert.equal((await c.driver.get(c.name))?.status, 'frozen');
      await c.driver.resume(c.name);
      assert.equal((await c.driver.get(c.name))?.status, 'running');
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
    id: 'C8',
    title: 'guest execution preserves input and output',
    async run(c) {
      await c.driver.launch(c.image, c.name);
      const result = await c.driver.exec(c.name, ['cat'], { stdin: 'hello\n' });
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout, 'hello\n');
    },
  },
  {
    id: 'C9',
    title: 'guest execution returns nonzero status',
    async run(c) {
      await c.driver.launch(c.image, c.name);
      const result = await c.driver.exec(c.name, ['sh', '-c', 'exit 7']);
      assert.equal(result.exitCode, 7);
    },
  },
  {
    id: 'C10',
    title: 'guest execution carries environment',
    async run(c) {
      await c.driver.launch(c.image, c.name);
      const result = await c.driver.exec(c.name, ['sh', '-c', 'printf %s "$EXAMPLE_LABEL"'], {
        env: { EXAMPLE_LABEL: 'a b=c' },
      });
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout, 'a b=c');
    },
  },
  {
    id: 'C11',
    requires: ['identity'],
    title: 'identity remains stable across restart',
    async run(c) {
      await c.driver.launch(c.image, c.name);
      const id = (await c.driver.get(c.name))?.instanceId;
      assert.ok(id);
      await c.driver.restart(c.name);
      assert.equal((await c.driver.get(c.name))?.instanceId, id);
    },
  },
  {
    id: 'C12',
    title: 'inventory contains the created place',
    async run(c) {
      await c.driver.create(c.image, c.name);
      assert.equal((await c.driver.list()).filter((item) => item.name === c.name).length, 1);
      assert.equal((await c.driver.get(c.name))?.status, 'stopped');
    },
  },
  {
    id: 'C13',
    requires: ['counters', 'pause'],
    title: 'resource observations and capabilities are well formed',
    async run(c) {
      await c.driver.launch(c.image, c.name);
      const sample = await c.driver.samples(c.name);
      assert.ok(sample.cpuNanoseconds !== undefined && sample.cpuNanoseconds >= 0);
      assert.ok(sample.memoryBytes !== undefined && sample.memoryBytes >= 0);
      const capabilities = c.driver.capabilities();
      assert.equal(new Set(capabilities).size, capabilities.length);
      assert.ok(capabilities.includes('pause'));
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
    id: 'C16',
    title: 'start fence refuses admission',
    async run(c) {
      if (!c.fenced) throw new Error('Backend cannot prepare a fenced driver');
      const { driver, commandCount } = c.fenced;
      const before = commandCount();
      await assert.rejects(() => driver.launch(c.image, c.name), StartRefusedError);
      assert.equal(commandCount(), before);
      await assert.rejects(() => driver.start(c.name), StartRefusedError);
      assert.equal(commandCount(), before);
    },
  },
  {
    id: 'C29',
    requires: ['fenced-restart-resume'],
    title: 'restart and resume fences refuse admission',
    async run(c) {
      if (!c.fenced) throw new Error('Backend cannot prepare a fenced driver');
      const { driver, commandCount } = c.fenced;
      const before = commandCount();
      await assert.rejects(() => driver.restart(c.name), StartRefusedError);
      await assert.rejects(() => driver.resume(c.name), StartRefusedError);
      assert.equal(commandCount(), before);
    },
  },
  {
    id: 'C17',
    requires: ['ipv4'],
    title: 'pinned IPv4 survives restart',
    async run(c) {
      if (!c.devices) throw new Error('Backend cannot prepare IPv4 device operations');
      await c.driver.launch(c.image, c.name);
      const deadline = Date.now() + c.timeoutSeconds * 1000;
      let address: string | undefined;
      do {
        address = (await c.driver.get(c.name))?.ipv4ByDevice?.[c.devices.device]?.[0];
        if (address) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      } while (Date.now() < deadline);
      assert.ok(address, 'No IPv4 address became available');
      await c.devices.pinIPv4(c.name, { device: c.devices.device, address });
      assert.equal(await c.devices.getPinnedIPv4(c.name, c.devices.device), address);
      await c.driver.restart(c.name);
      assert.equal(await c.devices.getPinnedIPv4(c.name, c.devices.device), address);
      const restartDeadline = Date.now() + c.timeoutSeconds * 1000;
      do {
        if ((await c.driver.get(c.name))?.ipv4ByDevice?.[c.devices.device]?.includes(address))
          return;
        await new Promise((resolve) => setTimeout(resolve, 250));
      } while (Date.now() < restartDeadline);
      assert.fail('Pinned IPv4 address did not return after restart');
    },
  },
  {
    id: 'C18',
    requires: ['tun'],
    title: 'TUN device is available in the guest',
    async run(c) {
      if (!c.devices) throw new Error('Backend cannot prepare TUN device operations');
      await c.driver.launch(c.image, c.name);
      await c.devices.addTunDevice(c.name);
      assert.ok((await c.devices.listDevices(c.name)).includes('tun'));
      const result = await c.driver.exec(c.name, ['test', '-c', '/dev/net/tun']);
      assert.equal(result.exitCode, 0);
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
  {
    id: 'C20',
    requires: ['identity'],
    title: 'replacement changes identity and leaves a sibling intact',
    async run(c) {
      const sibling = `${c.name}-sibling`;
      await c.driver.launch(c.image, sibling);
      await c.driver.launch(c.image, c.name);
      const first = (await c.driver.get(c.name))?.instanceId;
      assert.ok(first);
      await assert.rejects(() => c.driver.launch(c.image, c.name));
      const survivor = await c.driver.get(c.name);
      assert.equal(survivor?.instanceId, first);
      assert.equal(survivor.status, 'running');
      await c.driver.forceRemove(c.name);
      assert.equal((await c.driver.get(sibling))?.name, sibling);
      await c.driver.launch(c.image, c.name);
      assert.notEqual((await c.driver.get(c.name))?.instanceId, first);
      await c.driver.forceRemove(sibling);
    },
  },
  {
    id: 'C21',
    requires: ['root-exec', 'runtime-tmpfs'],
    title: 'restart clears guest runtime files',
    async run(c) {
      await c.driver.launch(c.image, c.name);
      assert.equal(
        (await c.driver.exec(c.name, ['touch', '/run/container-pods-marker'])).exitCode,
        0,
      );
      await c.driver.restart(c.name);
      assert.equal(
        (await c.driver.exec(c.name, ['test', '-e', '/run/container-pods-marker'])).exitCode,
        1,
      );
    },
  },
  {
    id: 'C22',
    requires: ['root-exec', 'runtime-tmpfs', 'pause'],
    title: 'pause and resume preserve guest runtime files',
    async run(c) {
      await c.driver.launch(c.image, c.name);
      assert.equal(
        (await c.driver.exec(c.name, ['touch', '/run/container-pods-marker'])).exitCode,
        0,
      );
      await c.driver.pause(c.name);
      await c.driver.resume(c.name);
      assert.equal(
        (await c.driver.exec(c.name, ['test', '-e', '/run/container-pods-marker'])).exitCode,
        0,
      );
    },
  },
  {
    id: 'C23',
    title: 'lookup distinguishes a sibling name',
    async run(c) {
      const sibling = `${c.name}-sibling`;
      await c.driver.launch(c.image, sibling);
      assert.equal(await c.driver.get(c.name), undefined);
      await c.driver.launch(c.image, c.name);
      assert.equal((await c.driver.get(c.name))?.name, c.name);
      await c.driver.forceRemove(sibling);
    },
  },
  {
    id: 'C24',
    title: 'start refuses an already running place',
    async run(c) {
      await c.driver.launch(c.image, c.name);
      await assert.rejects(() => c.driver.start(c.name));
      await c.driver.stop(c.name, { timeoutSeconds: c.timeoutSeconds });
      await c.driver.start(c.name);
      assert.equal((await c.driver.get(c.name))?.status, 'running');
    },
  },
  {
    id: 'C25',
    requires: ['root-exec'],
    title: 'guest execution runs as root when supported',
    async run(c) {
      await c.driver.launch(c.image, c.name);
      const result = await c.driver.exec(c.name, ['id', '-u']);
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout.trim(), '0');
    },
  },
  {
    id: 'C26',
    title: 'failed export preserves bytes and cleans staging',
    requires: ['archive-failure-injection'],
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
];
