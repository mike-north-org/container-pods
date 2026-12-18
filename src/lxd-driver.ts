/** LXD command execution and lifecycle safety boundaries. */
import type { Exec, ExecResult } from './exec.js';
import { validateInstanceName } from './lxd/name.js';
import { hasPendingOperation } from './lxd/operations.js';
import { parseSample } from './lxd/samples.js';
import { parseInventory } from './lxd/inventory.js';
import { StartRefusedError, type PodInfo, type PodSample } from './pod-driver.js';
export { StartRefusedError } from './pod-driver.js';

// Staging beside the destination makes replacement atomic on the same filesystem.
const exportScript = `set -eu
umask 077
parent=$(dirname -- "$2")
stage=$(mktemp -d -- "$parent/.container-pods-export.XXXXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
lxc export "$1" "$stage/archive" --instance-only
mv -fT -- "$stage/archive" "$2"`;

/** Dependencies required to run LXD commands. */
export interface LxdDriverOptions {
  /** Runs commands on the node containing the instances. */
  readonly exec: Exec;
  /** Returns whether the named pod may be brought into a running state. */
  readonly canStart: (name: string) => boolean | Promise<boolean>;
}

/** Construct an LXD driver using the caller's node executor and start fence. */
export function createLxdDriver(options: LxdDriverOptions) {
  async function command(args: readonly string[]): Promise<void> {
    const result = await options.exec({ command: 'lxc', args });
    if (result.exitCode !== 0) throw new Error(`lxc failed: ${result.stderr}`);
  }
  async function fence(name: string): Promise<void> {
    validateInstanceName(name);
    if (!(await options.canStart(name))) throw new StartRefusedError(name);
  }
  return {
    /** Provider implemented by this driver. */
    kind: 'lxd',
    /** Configurable LXD mechanisms; availability on a node is not probed. */
    capabilities(): readonly string[] {
      return ['cpu-share', 'disk-io', 'memory-throttle', 'pause', 'cpu-cap', 'memory-cap'];
    },
    /** Export an instance without snapshots, replacing the destination only on success. */
    async export(name: string, archive: string): Promise<void> {
      validateInstanceName(name);
      if (!archive) throw new TypeError('Invalid archive path');
      const result = await options.exec({
        command: 'sh',
        args: ['-c', exportScript, 'container-pods-export', name, archive],
      });
      if (result.exitCode !== 0) throw new Error(`lxc export failed: ${result.stderr}`);
    },
    /** Import a node-local archive into the caller-selected storage pool. */
    async import(archive: string, name: string, storage: string): Promise<void> {
      validateInstanceName(name);
      if (!archive || archive.startsWith('-') || !storage || storage.startsWith('-')) {
        throw new TypeError('Invalid archive path or storage pool');
      }
      await command(['import', archive, name, '--storage', storage]);
    },
    /** Observe the LXD inventory. */
    async list(): Promise<PodInfo[]> {
      const result = await options.exec({ command: 'lxc', args: ['list', '--format', 'json'] });
      if (result.exitCode !== 0) throw new Error(`lxc failed: ${result.stderr}`);
      return parseInventory(result.stdout);
    },
    /** Observe one instance, returning undefined only when absent. */
    async get(name: string): Promise<PodInfo | undefined> {
      validateInstanceName(name);
      const result = await options.exec({
        command: 'lxc',
        args: ['list', `^${name}$`, '--format', 'json'],
      });
      if (result.exitCode !== 0) throw new Error(`lxc failed: ${result.stderr}`);
      const entries = parseInventory(result.stdout);
      if (entries.length > 1 || entries.some((entry) => entry.name !== name))
        throw new Error('Ambiguous LXD inventory');
      return entries[0];
    },
    /** Read counters as reported by the node, omitting unavailable values. */
    async samples(name: string): Promise<PodSample> {
      validateInstanceName(name);
      const result = await options.exec({
        command: 'lxc',
        args: ['query', `/1.0/instances/${encodeURIComponent(name)}/state`],
      });
      if (result.exitCode !== 0) throw new Error(`lxc failed: ${result.stderr}`);
      return parseSample(result.stdout);
    },
    /** Observe unfinished LXD operations referring to this instance. */
    async pendingOperations(name: string): Promise<boolean> {
      validateInstanceName(name);
      const result = await options.exec({
        command: 'lxc',
        args: ['operation', 'list', '--format=json'],
      });
      if (result.exitCode !== 0) throw new Error(`lxc failed: ${result.stderr}`);
      return hasPendingOperation(result.stdout, name);
    },
    /** Override the primary NIC's IPv4 address. */
    async pinIPv4(name: string, address: string): Promise<void> {
      validateInstanceName(name);
      await command(['config', 'device', 'override', name, 'eth0', `ipv4.address=${address}`]);
    },
    /** Attach the node's TUN character device to the instance. */
    async addTunDevice(name: string): Promise<void> {
      validateInstanceName(name);
      await command([
        'config',
        'device',
        'add',
        name,
        'tun',
        'unix-char',
        'source=/dev/net/tun',
        'path=/dev/net/tun',
      ]);
    },
    /** List the instance's device names. */
    async listDevices(name: string): Promise<string[]> {
      validateInstanceName(name);
      const result = await options.exec({
        command: 'lxc',
        args: ['config', 'device', 'list', name],
      });
      if (result.exitCode !== 0) throw new Error(`lxc failed: ${result.stderr}`);
      return result.stdout.split('\n').filter((line) => line.length > 0);
    },
    /** Set LXD configuration entries without interpreting their values. */
    async setMetadata(name: string, entries: Readonly<Record<string, string>>): Promise<void> {
      validateInstanceName(name);
      const pairs = Object.entries(entries);
      if (pairs.some(([key]) => key.length === 0 || key.startsWith('-') || key.includes('='))) {
        throw new TypeError('Invalid metadata key');
      }
      if (pairs.length === 0) return;
      await command(['config', 'set', name, ...pairs.map(([key, value]) => `${key}=${value}`)]);
    },
    /** Run a guest command, preserving its exit status and output. */
    async exec(
      name: string,
      argv: readonly string[],
      settings: { env?: Readonly<Record<string, string>>; stdin?: string | Uint8Array } = {},
    ): Promise<ExecResult> {
      validateInstanceName(name);
      if (argv.length === 0) throw new TypeError('Guest command is empty');
      return options.exec({
        command: 'lxc',
        args: [
          'exec',
          name,
          ...Object.entries(settings.env ?? {}).flatMap(([key, value]) => [
            '--env',
            `${key}=${value}`,
          ]),
          '--',
          ...argv,
        ],
        ...(settings.stdin === undefined ? {} : { stdin: settings.stdin }),
      });
    },
    /** Launch an instance only if the caller permits it to run. */
    async launch(image: string, name: string): Promise<void> {
      await fence(name);
      await command(['launch', image, name]);
    },
    /** Create an instance without starting it. */
    async create(image: string, name: string): Promise<void> {
      validateInstanceName(name);
      await command(['init', image, name]);
    },
    /** Start a stopped instance after consulting the caller's fence. */
    async start(name: string): Promise<void> {
      await fence(name);
      await command(['start', name]);
    },
    /** Restart an instance only if the caller permits it to run. */
    async restart(name: string): Promise<void> {
      await fence(name);
      await command(['restart', name]);
    },
    /** Freeze a running instance. */
    async pause(name: string): Promise<void> {
      validateInstanceName(name);
      await command(['pause', name]);
    },
    /**
     * Unfreeze a frozen instance. Callers must serialize lifecycle operations
     * for the instance while the state is checked and the request is made.
     */
    async resume(name: string): Promise<void> {
      await fence(name);
      const path = `/1.0/instances/${encodeURIComponent(name)}/state`;
      const result = await options.exec({ command: 'lxc', args: ['query', path] });
      if (result.exitCode !== 0) throw new Error(`lxc failed: ${result.stderr}`);
      const state: unknown = JSON.parse(result.stdout);
      if (
        typeof state !== 'object' ||
        state === null ||
        !('status' in state) ||
        state.status !== 'Frozen'
      ) {
        throw new Error('Instance is not frozen');
      }
      await command([
        'query',
        path,
        '--request',
        'PUT',
        '--data',
        '{"action":"unfreeze"}',
        '--wait',
      ]);
    },
    /** Remove an instance without forcing it to stop. */
    async remove(name: string): Promise<void> {
      validateInstanceName(name);
      await command(['delete', name]);
    },
    /** Remove an instance even if it is running. */
    async forceRemove(name: string): Promise<void> {
      validateInstanceName(name);
      await command(['delete', '--force', name]);
    },
    /** Force an instance to stop. */
    async forceStop(name: string): Promise<void> {
      validateInstanceName(name);
      await command(['stop', '--force', name]);
    },
    /** Request a graceful stop with a caller-chosen timeout, without forcing. */
    async stop(name: string, settings: { timeoutSeconds: number }): Promise<void> {
      validateInstanceName(name);
      if (!Number.isSafeInteger(settings.timeoutSeconds) || settings.timeoutSeconds <= 0) {
        throw new TypeError('Invalid stop timeout');
      }
      await command(['stop', name, '--timeout', String(settings.timeoutSeconds)]);
    },
  };
}
