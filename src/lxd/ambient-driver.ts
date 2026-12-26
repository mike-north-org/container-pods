/** Execute native client operations within a single ambient namespace selection. */
import { posix } from 'node:path';
import { parse } from 'yaml';
import { StartRefusedError, type PodIdentityOptions } from '../pod-driver.js';
import { captureCreationConfig, isMetadataKey, validateImage } from './creation-input.js';
import {
  type AmbientLxdDriverOptions,
  type LxdCreateOptions,
  type LxdDriver,
} from '../lxd-driver.js';
import type { ExecRequest } from '../exec.js';
import { ambientCommand } from './ambient-command.js';
import {
  LxdAmbientUnsupportedError,
  type LxdAmbientOperation,
  type LxdAmbientUnsupportedReason,
} from './ambient-error.js';
import { isPodName } from '../pod-name.js';
import { parseAmbientExactInventory, parseInventory } from './inventory.js';
import { validateDeviceName, validateInstanceName, validateNewInstanceName } from './name.js';
import { configuredEnvironment, diskDefinition, proxyDefinition } from './template-config.js';
import { registerGuestUpdateRefusal } from './guest-update-driver.js';
import {
  dispatchMutation,
  observeExecutor,
  observeInput,
  wrapMutation,
} from '../invocation-boundary.js';
import { markLibraryError } from '../error-ownership.js';
import { isProviderError, providerError } from '../mutation-error.js';
import { LxdCreateIndeterminateError } from '../lxd-driver.js';

/** Stage privately alongside the destination so publication is an atomic rename. */
const exportScript = `set -eu
umask 077
stage=$(mktemp -d -- "$3/.container-pods-export.XXXXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
lxc export --instance-only "$1" "$stage/archive"
mv -fT -- "$stage/archive" "$2"`;

/** Reject operands that could occupy an option token in native argv. */
function operand(value: string): string {
  if (value.startsWith('-')) throw new TypeError('Invalid LXD operand: leading hyphen');
  return value;
}

/** Guard the complete token. A leading hyphen in the value after '=' is literal. */
function assignments(entries: Readonly<Record<string, string>>): string[] {
  return Object.entries(entries).map(([key, value]) => operand(`${key}=${value}`));
}

/** Refuse a guarantee that cannot be provided within one native invocation. */
function refuse(operation: LxdAmbientOperation, reason: LxdAmbientUnsupportedReason): never {
  throw markLibraryError(new LxdAmbientUnsupportedError(operation, reason));
}

/** Keep asynchronous method refusals in the driver's promise-based contract. */
function rejected(
  operation: LxdAmbientOperation,
  reason: LxdAmbientUnsupportedReason,
): Promise<never> {
  return Promise.reject(markLibraryError(new LxdAmbientUnsupportedError(operation, reason)));
}

/** An ambient lookup found no matching instance. @public */
export class LxdAmbientInstanceNotFoundError extends Error {
  /** Identify the missing instance in the ambient context. */
  constructor(
    /** Name absent from the ambient lookup. */
    readonly instanceName: string,
  ) {
    super(`LXD instance ${instanceName} not found`);
    this.name = 'LxdAmbientInstanceNotFoundError';
  }
}

/** Build the complete ambient facade without resolving a remote or project. */
export function createAmbientLxdDriver(options: AmbientLxdDriverOptions): LxdDriver {
  const { exec, streamingExec, canStart } = options;

  /** Preserve command diagnostics and use the executor's ordinary client environment. */
  async function command(args: readonly string[], signal?: AbortSignal): Promise<void> {
    await ambientCommand(
      (request) => dispatchMutation(() => observeExecutor(() => exec(request))),
      args,
      signal,
    );
  }

  /** Use only name-based authorization, before submitting a start-capable command. */
  function fence(name: string): void | Promise<void> {
    const decision = observeInput(() => canStart.call(options, name));
    if (typeof decision === 'boolean') {
      if (!decision) throw markLibraryError(new StartRefusedError(name));
      return;
    }
    return observeExecutor(() => Promise.resolve(decision)).then((allowed) => {
      if (!allowed) throw markLibraryError(new StartRefusedError(name));
    });
  }

  /** Reject identity conditions before admitting a lifecycle command. */
  function lifecycle(
    operation: LxdAmbientOperation,
    args: string[],
    starts = false,
  ): (name: string, settings?: PodIdentityOptions) => Promise<void> {
    return async (name, settings) => {
      if (settings?.expectedInstanceId !== undefined) refuse(operation, 'identity-required');
      validateInstanceName(name);
      if (starts) {
        const pending = fence(name);
        if (pending) await pending;
      }
      await command([...args, name]);
    };
  }

  /** Have the native client resolve the image and apply initial config during creation. */
  async function create(
    operation: 'init' | 'launch',
    image: string,
    name: string,
    settings?: LxdCreateOptions,
  ) {
    validateNewInstanceName(name);
    validateImage(image);
    const config = captureCreationConfig(settings);
    if (config && Object.keys(config).some((key) => key.includes('='))) {
      throw new TypeError('Invalid LXD config key');
    }
    const signal = settings?.signal;
    signal?.throwIfAborted();
    if (operation === 'launch') {
      const pending = fence(name);
      if (pending) await pending;
    }
    signal?.throwIfAborted();
    try {
      await command(
        [operation, image, name, ...assignments(config ?? {}).flatMap((pair) => ['-c', pair])],
        signal,
      );
    } catch (cause) {
      throw markLibraryError(
        new LxdCreateIndeterminateError(
          operation === 'init' ? 'create' : 'launch',
          name,
          '',
          cause,
        ),
      );
    }
  }

  /** Pass a regex-literal DNS label and resolve prefix matches locally. */
  async function get(name: string) {
    validateInstanceName(name);
    if (!isPodName(name)) throw new TypeError('Invalid LXD lookup name');
    const result = await ambientCommand(exec, ['list', name, '--format=json']);
    return parseAmbientExactInventory(result.stdout, name);
  }

  /** Share guest argv boundaries across buffered, streamed and terminal execution. */
  function guestRequest(
    name: string,
    argv: readonly string[],
    settings: NonNullable<Parameters<LxdDriver['exec']>[2]>,
    terminal = false,
  ): ExecRequest {
    validateInstanceName(name);
    if (argv.length === 0) throw new TypeError('Guest command is empty');
    const { cwd, env, signal, stdin, forceNoninteractive } = settings;
    return {
      command: 'lxc',
      args: [
        'exec',
        name,
        ...(terminal
          ? ['--force-interactive']
          : forceNoninteractive === false
            ? []
            : ['--force-noninteractive']),
        ...(cwd === undefined ? [] : ['--cwd', operand(cwd)]),
        ...assignments(env ?? {}).flatMap((pair) => ['--env', pair]),
        '--',
        ...argv,
      ],
      ...(signal === undefined ? {} : { signal }),
      ...(stdin === undefined ? {} : { stdin }),
    };
  }

  /** Submit all validated settings together so the namespace is selected once. */
  async function set(name: string, entries: Readonly<Record<string, string>>) {
    const pairs = assignments(entries);
    if (pairs.length) await command(['config', 'set', name, ...pairs]);
  }

  /** Attach a device using the same provider definitions as scoped mode. */
  async function addDevice(
    name: string,
    device: string,
    definition: Record<string, string> & { type: string },
  ) {
    const { type, ...fields } = definition;
    await command(['config', 'device', 'add', name, device, type, ...assignments(fields)]);
  }

  const driver: LxdDriver = {
    kind: 'lxd',
    capabilities: () => ['pause'],
    async list() {
      return parseInventory((await ambientCommand(exec, ['list', '--format=json'])).stdout);
    },
    get,
    async requireInstance(name) {
      const instance = await get(name);
      if (!instance) throw new LxdAmbientInstanceNotFoundError(name);
      return instance;
    },
    // These operations need project context, conditional writes, or multiple commands.
    samples: () => rejected('samples', 'project-unsafe-query'),
    pendingOperations: () => rejected('pendingOperations', 'project-context-required'),
    resume: (_name, settings) =>
      rejected(
        'resume',
        settings?.expectedInstanceId === undefined ? 'project-unsafe-query' : 'identity-required',
      ),
    pinIPv4: () => rejected('pinIPv4', 'conditional-write-required'),
    apply: () => rejected('apply', 'conditional-write-required'),
    prepare: () => rejected('prepare', 'multi-command-required'),
    launch: (image, name, settings) => create('launch', image, name, settings),
    create: (image, name, settings) => create('init', image, name, settings),
    createWithOptions: (image, name, settings) => create('init', image, name, settings),
    start: lifecycle('start', ['start'], true),
    restart: lifecycle('restart', ['restart'], true),
    pause: lifecycle('pause', ['pause']),
    async forceStop(name, settings) {
      if (settings?.expectedInstanceId !== undefined) refuse('forceStop', 'identity-required');
      validateInstanceName(name);
      await command(['stop', name, '--force']);
    },
    remove: lifecycle('remove', ['delete']),
    forceRemove: lifecycle('forceRemove', ['delete', '--force']),
    async stop(name, settings) {
      if (settings.expectedInstanceId !== undefined) refuse('stop', 'identity-required');
      const { timeoutSeconds } = settings;
      if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds <= 0)
        throw new TypeError('Invalid stop timeout');
      validateInstanceName(name);
      await command(['stop', name, '--timeout', String(timeoutSeconds)]);
    },
    async exec(name, argv, settings = {}) {
      return exec(guestRequest(name, argv, settings));
    },
    async execStream(name, argv, settings, sink) {
      const request = guestRequest(name, argv, settings);
      if (!streamingExec || typeof sink !== 'function')
        throw new TypeError('Streaming transport and sink are required');
      return streamingExec(request, sink);
    },
    async execTerminal(name, argv, settings = {}) {
      return exec(guestRequest(name, argv, settings, true));
    },
    async setMetadata(name, entries) {
      validateInstanceName(name);
      const pairs = Object.entries(entries);
      if (pairs.some(([key]) => !isMetadataKey(key)))
        throw new TypeError('Invalid LXD metadata key');
      if (
        pairs.some(
          ([key, value]) =>
            !key ||
            key.startsWith('-') ||
            /[=\0]/.test(key) ||
            typeof value !== 'string' ||
            value.includes('\0'),
        )
      )
        throw new TypeError('Invalid metadata');
      await set(name, Object.fromEntries(pairs));
    },
    async setEnvironment(name, entries) {
      validateInstanceName(name);
      const pairs = Object.entries(entries);
      if (
        pairs.some(
          ([key, value]) =>
            !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
            typeof value !== 'string' ||
            !value ||
            value.includes('\0'),
        )
      )
        throw new TypeError('Invalid environment');
      await set(
        name,
        Object.fromEntries(pairs.map(([key, value]) => [`environment.${key}`, value])),
      );
    },
    async getConfiguredEnvironment(name) {
      validateInstanceName(name);
      const { stdout } = await ambientCommand(exec, ['config', 'show', '--expanded', name]);
      const document: unknown = parse(stdout, { schema: 'failsafe', maxAliasCount: 0 });
      if (typeof document !== 'object' || document === null || !('config' in document))
        throw new TypeError('Invalid instance configuration');
      return configuredEnvironment(document.config);
    },
    async getPinnedIPv4(name, device) {
      validateInstanceName(name);
      if (!device || device.startsWith('-') || /[\s\p{Cc}]/u.test(device))
        throw new TypeError('Invalid NIC');
      return (
        await ambientCommand(exec, ['config', 'device', 'get', name, device, 'ipv4.address'])
      ).stdout.trim();
    },
    async listDevices(name) {
      validateInstanceName(name);
      const { stdout } = await ambientCommand(exec, ['config', 'device', 'list', name]);
      return stdout.split('\n').filter(Boolean);
    },
    async addDiskDevice(name, device, mount) {
      validateInstanceName(name);
      validateDeviceName(device);
      if (
        !mount.source.startsWith('/') ||
        !mount.target.startsWith('/') ||
        /\p{Cc}/u.test(mount.source + mount.target)
      )
        throw new TypeError('Invalid disk path');
      await addDevice(name, device, diskDefinition(mount));
    },
    async addProxyDevice(name, device, port) {
      validateInstanceName(name);
      validateDeviceName(device);
      if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new TypeError('Invalid proxy port');
      await addDevice(name, device, proxyDefinition(port));
    },
    async addTunDevice(name) {
      validateInstanceName(name);
      await addDevice(name, 'tun', {
        type: 'unix-char',
        source: '/dev/net/tun',
        path: '/dev/net/tun',
      });
    },
    async export(name, archive) {
      validateInstanceName(name);
      if (!archive) throw new TypeError('Invalid archive path');
      operand(archive);
      const result = await dispatchMutation(() =>
        exec({
          command: 'sh',
          args: [
            '-c',
            exportScript,
            'container-pods-export',
            name,
            archive,
            posix.dirname(archive),
          ],
        }),
      );
      if (result.exitCode !== 0 || result.signal !== null)
        throw providerError('lxc export failed', result.stderr || result.signal);
    },
    async import(archive, name, storage) {
      validateInstanceName(name);
      // LXD interprets a colon-terminated first operand as a remote selector.
      if (
        !archive ||
        archive.startsWith('-') ||
        archive.endsWith(':') ||
        !storage ||
        storage.startsWith('-')
      )
        throw new TypeError('Invalid archive path or storage pool');
      await command(['import', archive, name, '--storage', storage]);
    },
  };
  function classify<A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) {
    return wrapMutation(
      `lxd-ambient.${name}`,
      (_boundary, ...args: A) => fn(...args),
      (error): error is Error =>
        isProviderError(error) ||
        error instanceof StartRefusedError ||
        error instanceof LxdAmbientUnsupportedError ||
        error instanceof LxdCreateIndeterminateError,
    );
  }
  driver.create = classify('create', driver.create.bind(driver));
  driver.createWithOptions = classify('createWithOptions', driver.createWithOptions.bind(driver));
  driver.launch = classify('launch', driver.launch.bind(driver));
  driver.start = classify('start', driver.start.bind(driver));
  driver.stop = classify('stop', driver.stop.bind(driver));
  driver.forceStop = classify('forceStop', driver.forceStop.bind(driver));
  driver.restart = classify('restart', driver.restart.bind(driver));
  driver.pause = classify('pause', driver.pause.bind(driver));
  driver.resume = classify('resume', driver.resume.bind(driver));
  driver.remove = classify('remove', driver.remove.bind(driver));
  driver.forceRemove = classify('forceRemove', driver.forceRemove.bind(driver));
  driver.apply = classify('apply', driver.apply.bind(driver));
  driver.prepare = classify('prepare', driver.prepare.bind(driver));
  driver.pinIPv4 = classify('pinIPv4', driver.pinIPv4.bind(driver));
  driver.setMetadata = classify('setMetadata', driver.setMetadata.bind(driver));
  driver.setEnvironment = classify('setEnvironment', driver.setEnvironment.bind(driver));
  driver.addDiskDevice = classify('addDiskDevice', driver.addDiskDevice.bind(driver));
  driver.addProxyDevice = classify('addProxyDevice', driver.addProxyDevice.bind(driver));
  driver.addTunDevice = classify('addTunDevice', driver.addTunDevice.bind(driver));
  driver.export = classify('export', driver.export.bind(driver));
  driver.import = classify('import', driver.import.bind(driver));
  registerGuestUpdateRefusal(driver, () => refuse('updateGuest', 'multi-command-required'));
  return driver;
}
