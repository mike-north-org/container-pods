/** Portable contract cases for pod driver implementations and their test backends. */
import assert from 'node:assert/strict';
import { StartRefusedError, type PodDriver } from './pod-driver.js';

/** Test conditions that cannot be arranged by the driver under test alone. */
export type ConformanceScenario =
  | { readonly kind: 'state'; readonly state: 'running' | 'stopped' | 'frozen' | 'other' }
  | { readonly kind: 'malformed-inventory' }
  | { readonly kind: 'graceful-stop-fails' }
  | { readonly kind: 'operation'; readonly outcome: string };

/** Dependencies supplied by a backend for an independent test case. */
export interface ConformanceContext {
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
  /** Provider-specific network and device operations, when supported. */
  readonly devices?: {
    readonly pinIPv4: (name: string, address: string) => Promise<void>;
    readonly addTunDevice: (name: string) => Promise<void>;
    readonly listDevices: (name: string) => Promise<string[]>;
  };
}

/** A runner-independent contract case, using node assertions. */
export interface ConformanceCase {
  /** Stable case identifier. */
  readonly id: string;
  /** Human-readable contract. */
  readonly title: string;
  /** True when the case requires fabricated backend observations. */
  readonly fabricated?: boolean;
  /** Execute the case with a fresh name. */
  readonly run: (context: ConformanceContext) => Promise<void>;
}

async function prepare(context: ConformanceContext, scenario: ConformanceScenario): Promise<void> {
  if (!context.prepare) throw new Error(`Backend cannot prepare ${scenario.kind}`);
  await context.prepare(scenario, context.name);
}

/** Contract cases usable from any JavaScript test runner. */
export const podDriverConformance: readonly ConformanceCase[] = [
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
      await assert.rejects(() => c.driver.remove(c.name));
      await c.driver.forceRemove(c.name);
      assert.equal(await c.driver.get(c.name), undefined);
    },
  },
  {
    id: 'C6',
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
        assert.equal(await c.driver.pendingOperations(c.name), expected);
      }
    },
  },
  {
    id: 'C16',
    title: 'start fence refuses before executing commands',
    async run(c) {
      if (!c.fenced) throw new Error('Backend cannot prepare a fenced driver');
      const { driver, commandCount } = c.fenced;
      const before = commandCount();
      await assert.rejects(() => driver.launch(c.image, c.name), StartRefusedError);
      await assert.rejects(() => driver.start(c.name), StartRefusedError);
      await assert.rejects(() => driver.restart(c.name), StartRefusedError);
      await assert.rejects(() => driver.resume(c.name), StartRefusedError);
      assert.equal(commandCount(), before);
    },
  },
  {
    id: 'C17',
    title: 'pinned IPv4 survives restart',
    async run(c) {
      if (!c.devices) throw new Error('Backend cannot prepare IPv4 device operations');
      await c.driver.launch(c.image, c.name);
      const deadline = Date.now() + c.timeoutSeconds * 1000;
      let address: string | undefined;
      do {
        address = (await c.driver.get(c.name))?.ipv4;
        if (address) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      } while (Date.now() < deadline);
      assert.ok(address, 'No IPv4 address became available');
      await c.devices.pinIPv4(c.name, address);
      await c.driver.restart(c.name);
      const restartDeadline = Date.now() + c.timeoutSeconds * 1000;
      do {
        if ((await c.driver.get(c.name))?.ipv4 === address) return;
        await new Promise((resolve) => setTimeout(resolve, 250));
      } while (Date.now() < restartDeadline);
      assert.fail('Pinned IPv4 address did not return after restart');
    },
  },
  {
    id: 'C18',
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
      await c.driver.launch(c.image, c.name);
      await prepare(c, { kind: 'graceful-stop-fails' });
      await assert.rejects(() => c.driver.stop(c.name, { timeoutSeconds: c.timeoutSeconds }));
      assert.equal((await c.driver.get(c.name))?.status, 'running');
    },
  },
  {
    id: 'C20',
    title: 'replacement changes identity and leaves a sibling intact',
    async run(c) {
      const sibling = `${c.name}-sibling`;
      await c.driver.launch(c.image, sibling);
      await c.driver.launch(c.image, c.name);
      const first = (await c.driver.get(c.name))?.instanceId;
      assert.ok(first);
      await assert.rejects(() => c.driver.launch(c.image, c.name));
      await c.driver.forceRemove(c.name);
      assert.equal((await c.driver.get(sibling))?.name, sibling);
      await c.driver.launch(c.image, c.name);
      assert.notEqual((await c.driver.get(c.name))?.instanceId, first);
      await c.driver.forceRemove(sibling);
    },
  },
  {
    id: 'C21',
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
    title: 'guest execution uses the image default user',
    async run(c) {
      await c.driver.launch(c.image, c.name);
      const result = await c.driver.exec(c.name, ['id', '-u']);
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout.trim(), '0');
    },
  },
];
