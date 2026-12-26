/**
 * Pod lifecycle and settings for host folders with no process isolation.
 * Caller inputs stay within the documented filesystem scope. A process
 * running as the same host user can already change any of that user's paths;
 * races with such changes are outside the threat model.
 */
import { randomUUID } from 'node:crypto';
import { markLibraryError } from './error-ownership.js';
import {
  BareJournalError,
  BareDrainRefusedError,
  BareQuarantineError,
  BareLockError,
  BarePythonVersionError,
  BareStorageError,
  BareUnsupportedError,
} from './bare/error.js';
import {
  BareExecError,
  BareLockRefusedError,
  bareFilesystem,
  bareLockPath,
  bareNode,
} from './bare/filesystem.js';
import { isProviderError, parseProviderJson } from './mutation-error.js';
import {
  observeExecutor,
  observeInput,
  structuredRefusal,
  wrapMutation,
} from './invocation-boundary.js';
import { normalizeBarePath } from './bare/path.js';
import { runPrioritized } from './bare/priority.js';
import { supportsBareSetting } from './bare/setting.js';
import { parseBareState, type BareState } from './bare/state.js';
import type { Exec, ExecResult } from './exec.js';
import {
  PodReplacedError,
  StartRefusedError,
  type GuestExecOptions,
  type PodDriver,
  type PodInfo,
  type PodIdentityOptions,
  type PodStartIdentity,
} from './pod-driver.js';
import { isPodName } from './pod-name.js';
import {
  isApplyResultForRequest,
  parseApplyResult,
  type ApplyResult,
  type JsonScalar,
  type ParsedApplyRequest,
  type SettingRequest,
  type SettingResult,
} from './settings.js';

/** Node dependencies and the admission fence for a bare workspace provider. @public */
export interface BareDriverOptions {
  /** Executes on the host and captures bytes when requested; createLocalExec supports this. */
  readonly exec: Exec;
  /** Absolute path of the node's Python 3.12 or later interpreter. */
  readonly python: string;
  /** Existing absolute directory. Ownership is observable but need not match the caller. Commands run in `<root>/<name>/workspace`. */
  readonly root: string;
  /** Authorizes admission by name before any start observation. */
  readonly startFence: (name: string) => boolean | Promise<boolean>;
  /** Opt-in identity-aware fence; may read pod state before it runs. */
  readonly startFenceIdentity?: (pod: PodStartIdentity) => boolean | Promise<boolean>;
}

/**
 * macOS boolean extension key for the guest's own internal Darwin background
 * mark. True sets and verifies it, false clears and verifies it, and clear
 * removes the requirement. An external mark can still keep the guest
 * backgrounded. taskpolicy(8) describes the mark's scheduling, I/O throttling
 * and Apple Silicon efficiency-core effects. Effective policy also depends on
 * other kernel inputs.
 * @see https://keith.github.io/xcode-man-pages/taskpolicy.8.html
 * @see https://github.com/apple-oss-distributions/xnu/blob/main/bsd/kern/kern_resource.c
 * @see https://github.com/apple-oss-distributions/xnu/blob/main/osfmk/kern/task_policy.c
 * @public
 */
export const bareMacosBackground = 'darwinBackground';

/**
 * A bare pod provides no isolation or resource limits. Commands run with the
 * host user's access and the workspace as their working directory. Start opens
 * command admission. Stop, forceStop and restart do not signal commands that
 * already started, and stop's timeout does not wait for processes to exit.
 * Stopped admission does not establish that the workspace is drained.
 *
 * A node-side lock serializes changes and guest admission across instances.
 * After bounded contention a {@link BareLockError} names the occupied lock.
 * A crashed holder's lock requires operator removal after ownership has been
 * checked. Callers control the root and archive paths and keep managed paths
 * free of mounts. Concurrent layout changes by the same host user are outside
 * the scope of caller-input protection.
 * @public
 */
export interface BareDriver extends PodDriver {
  /** Discriminates the host command and prioritization semantics. */
  readonly kind: 'bare-macos' | 'bare-linux';
  /** Observe only the committed slot for creation recovery, without recovering its journal. */
  observeCreation(name: string): Promise<PodInfo | undefined | 'undecidable'>;
  /**
   * Publish a stopped pod with the supplied metadata. To resolve an uncertain
   * outcome, choose a unique token before creation and use {@link resolveCreation}
   * to compare it with the observed pod, then retain its instanceId for fencing.
   */
  create(image: string, name: string, options?: BareCreateOptions): Promise<void>;
  /** Publish as in create with running admission after the fence authorizes it; use the same token recovery recipe. */
  launch(image: string, name: string, options?: BareCreateOptions): Promise<void>;
  /** Open command admission for a stopped bare pod after the start fence allows it. */
  start(name: string, options?: PodIdentityOptions): Promise<void>;
  /** Bare pods cannot freeze host processes. Reject with {@link BareUnsupportedError} before dispatch. */
  pause(name: string, options?: PodIdentityOptions): Promise<void>;
  /** Bare pods have no frozen state to resume. Reject with {@link BareUnsupportedError} before dispatch. */
  resume(name: string, options?: PodIdentityOptions): Promise<void>;
  /** Close admission without signalling or waiting. Requires a positive integer timeout. */
  stop(
    name: string,
    settings: {
      /** Positive timeout accepted by the shared stop contract. */
      timeoutSeconds: number;
    } & PodIdentityOptions,
  ): Promise<void>;
  /** Close admission without signalling or waiting. */
  forceStop(name: string, options?: PodIdentityOptions): Promise<void>;
  /** Close admission, then attempt the fenced reopen. Existing processes continue. */
  restart(name: string, options?: PodIdentityOptions): Promise<void>;
  /**
   * Run a guest with its output descriptors attached directly to the executor.
   * An observed signal after an exec attempt is attributed to the guest only
   * when it emitted output. A silent signal could have occurred on either side
   * of exec. In that case, or without a termination receipt, throws
   * {@link BareAdmissionError} with the output received.
   * A byte-capable executor is required; missing bytes raise BareExecutorError
   * with the received text after the guest may already have run.
   */
  exec(name: string, argv: readonly string[], settings?: GuestExecOptions): Promise<ExecResult>;
  /**
   * Archive saved state and workspace files, directories and symlinks, with
   * modes and mtimes. ACLs, xattrs and flags are excluded. Unsupported
   * entries prevent publication. The workspace must stay stable while read.
   * Stage beside the archive. A lost publication reply leaves the outcome unknown.
   */
  export(name: string, archive: string): Promise<void>;
  /** Restore saved state in a named sibling stage under the root before exclusive publication. */
  import(archive: string, name: string, storage: string): Promise<void>;
}

/** Metadata committed with a newly published bare pod. @public */
export interface BareCreateOptions {
  /** Caller-selected metadata entries stored in the initial pod state. */
  readonly metadata?: Readonly<Record<string, string>>;
}

/** Create a macOS host-folder provider. A bare pod provides no isolation. @public */
export function createBareMacosDriver(options: BareDriverOptions): BareDriver {
  return createBareDriver('macos', options);
}

/** Create a Linux host-folder provider. A bare pod provides no isolation. @public */
export function createBareLinuxDriver(options: BareDriverOptions): BareDriver {
  return createBareDriver('linux', options);
}

/** A bare pod name must identify just one directory entry. */
function validateInstanceName(name: string): void {
  if (!isPodName(name)) throw new TypeError('Invalid bare pod name');
}

/** Validate and snapshot caller metadata before dispatching a creation request. */
function initialMetadata(options?: BareCreateOptions): string {
  return observeInput(() => {
    const pairs = Object.entries(options?.metadata ?? {});
    if (
      pairs.some(
        ([key, value]) =>
          !key || key.startsWith('-') || key.includes('=') || typeof value !== 'string',
      )
    )
      throw new TypeError('Invalid metadata');
    return JSON.stringify(Object.fromEntries(pairs));
  });
}

/** Resolve syntax on the caller without changing which node owns the path. */
function nodePath(path: string): string {
  return normalizeBarePath(path);
}

/** The archive operand names a file, including when the destination is absent. */
function archivePath(path: string): string {
  const absolute = nodePath(path);
  if (path.endsWith('/')) throw new TypeError('Invalid archive file path');
  return absolute;
}

/** Project only the observations supported by the provider. */
function info(name: string, state: BareState): PodInfo {
  return {
    name,
    status: state.status,
    rawStatus: state.status,
    metadata: state.metadata,
    ...(state.instanceId === undefined ? {} : { instanceId: state.instanceId }),
    ...(state.creationInstanceId === undefined
      ? {}
      : { creationInstanceId: state.creationInstanceId }),
  };
}

/** Build the host-independent driver around the selected command semantics. */
function createBareDriver(
  platform: 'macos' | 'linux',
  { exec, python, root: suppliedRoot, startFence, startFenceIdentity }: BareDriverOptions,
): BareDriver {
  const root = nodePath(suppliedRoot);
  const interpreter = nodePath(python);
  const node = bareNode(exec, interpreter, root, platform);
  const rawFs = bareFilesystem(node, root);
  /** Distinguish management requests from observations before classifying their failures. */
  const fs: typeof rawFs = async (operation, ...args) => {
    const mutating = [
      'create',
      'start',
      'stop',
      'remove',
      'prepare-restart',
      'finish-restart',
      'setting',
      'metadata',
      'export',
      'prepare-import',
      'finish-import',
    ].includes(operation);
    try {
      return await rawFs(operation, ...args);
    } catch (error) {
      if (error instanceof BareExecError) throw error.rejection;
      if (!mutating) throw error;
      if (error instanceof BareLockRefusedError || error instanceof BarePythonVersionError)
        throw structuredRefusal(error);
      throw error;
    }
  };

  const fence = async (name: string, instanceId?: string): Promise<void> => {
    const pod = { name, ...(instanceId === undefined ? {} : { instanceId }) };
    const permitted = await observeExecutor(() =>
      Promise.resolve(startFenceIdentity ? startFenceIdentity(pod) : startFence(name)),
    );
    if (!permitted) throw markLibraryError(new StartRefusedError(name));
  };
  const read = async (name: string): Promise<BareState | undefined> => {
    const encoded = await fs('read', name);
    if (encoded === '') return undefined;
    return parseBareState(encoded, platform);
  };
  /** A failed or malformed observation cannot establish that a pod is drained. */
  const drain = (value: unknown): NonNullable<PodInfo['drain']> => {
    try {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const result = value as Record<string, unknown>;
        const count = result.uninspectable;
        if (result.status === 'drained' && Number.isSafeInteger(count) && (count as number) >= 0)
          return { status: 'drained', scope: 'current-user', uninspectable: count as number };
        if (
          result.status === 'not-drained' &&
          Array.isArray(result.pids) &&
          result.pids.length > 0 &&
          Number.isSafeInteger(count) &&
          (count as number) >= 0 &&
          result.pids.every((pid: unknown) => Number.isSafeInteger(pid) && (pid as number) > 0)
        )
          return {
            status: 'not-drained',
            scope: 'current-user',
            pids: result.pids as number[],
            uninspectable: count as number,
          };
        if (result.status === 'undetermined' && typeof result.reason === 'string' && result.reason)
          return { status: 'undetermined', scope: 'current-user', reason: result.reason };
      }
      return { status: 'undetermined', scope: 'current-user', reason: 'Invalid drain observation' };
    } catch {
      return {
        status: 'undetermined',
        scope: 'current-user',
        reason: 'Drain observation unavailable',
      };
    }
  };
  /** Read identity and drain from the same locked node observation. */
  const inventory = async (name: string): Promise<PodInfo | undefined> => {
    const encoded = await fs('inventory-read', name);
    if (encoded === '') return undefined;
    const value: unknown = parseProviderJson(encoded);
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new TypeError('Invalid bare inventory');
    const record = value as Record<string, unknown>;
    return {
      ...info(name, parseBareState(JSON.stringify(record.state), platform)),
      drain: drain(record.drain),
    };
  };

  /** Complete a prepared transaction with its ownership token and the caller's decision. */
  const finishFenced = async (
    operation: 'finish-restart' | 'finish-import',
    name: string,
    holder: string,
    needsFence: boolean,
    instanceId?: string,
  ): Promise<void> => {
    try {
      if (needsFence) await fence(name, instanceId);
    } catch (failure) {
      await fs(operation, name, ['refuse'], undefined, holder);
      throw failure;
    }
    await fs(operation, name, ['allow'], undefined, holder);
  };
  /** Prepared work retains its lock, so a damaged identity must not reach an identity-aware fence. */
  const preparedIdentity = (name: string, encoded: string | undefined): string | undefined => {
    if (!encoded && !startFenceIdentity) return undefined;
    let cause: unknown;
    try {
      const identity = parseProviderJson(encoded ?? '');
      if (identity === null) return undefined;
      if (typeof identity === 'string') return identity;
    } catch (error) {
      cause = error;
    }
    throw markLibraryError(new BareLockError(bareLockPath(root, name), { cause }));
  };
  const expectation = (options?: PodIdentityOptions): string[] => {
    const expected = observeInput(() => options?.expectedInstanceId);
    return expected === undefined ? [] : [`expected:${expected}`];
  };
  const remove = async (
    name: string,
    force: boolean,
    options?: PodIdentityOptions,
  ): Promise<void> => {
    validateInstanceName(name);
    await fs('remove', name, [...expectation(options), force ? 'force' : 'ordinary']);
  };

  const driver: BareDriver = {
    kind: platform === 'macos' ? 'bare-macos' : 'bare-linux',
    async observeCreation(name) {
      validateInstanceName(name);
      const encoded = await fs('creation-read', name);
      if (encoded.trim() === 'undecidable') return 'undecidable';
      return encoded === '' ? undefined : info(name, parseBareState(encoded, platform));
    },
    async create(image, name, options) {
      validateInstanceName(name);
      await fs(
        'create',
        name,
        [nodePath(image), 'stopped', randomUUID()],
        initialMetadata(options),
      );
    },
    async launch(image, name, options) {
      validateInstanceName(name);
      const source = nodePath(image);
      const instanceId = randomUUID();
      const metadata = initialMetadata(options);
      await fence(name, instanceId);
      await fs('create', name, [source, 'running', instanceId], metadata);
    },
    async start(name, options) {
      validateInstanceName(name);
      const expected = observeInput(() => options?.expectedInstanceId);
      if (!startFenceIdentity) await fence(name);
      if (expected !== undefined)
        await fs('identity-check', name, expectation({ expectedInstanceId: expected }));
      const observed = expected ?? (await read(name))?.instanceId;
      if (startFenceIdentity) await fence(name, observed);
      await fs(
        'start',
        name,
        observed === undefined ? [] : expectation({ expectedInstanceId: observed }),
      );
    },
    async stop(name, { timeoutSeconds, expectedInstanceId }) {
      if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds <= 0) {
        throw new TypeError('Invalid stop timeout');
      }
      validateInstanceName(name);
      await fs(
        'stop',
        name,
        expectedInstanceId === undefined ? [] : expectation({ expectedInstanceId }),
      );
    },
    async forceStop(name, options) {
      validateInstanceName(name);
      await fs('stop', name, expectation(options));
    },
    async pause(name, options) {
      if (observeInput(() => options?.expectedInstanceId) !== undefined) {
        validateInstanceName(name);
        await fs('identity-check', name, expectation(options));
      }
      throw markLibraryError(new BareUnsupportedError('pause'));
    },
    async resume(name, options) {
      if (observeInput(() => options?.expectedInstanceId) !== undefined) {
        validateInstanceName(name);
        await fs('identity-check', name, expectation(options));
      }
      throw markLibraryError(new BareUnsupportedError('resume'));
    },
    async restart(name, options) {
      validateInstanceName(name);
      const holder = randomUUID();
      const identity = await fs('prepare-restart', name, expectation(options), undefined, holder);
      const actual = preparedIdentity(name, identity);
      await finishFenced('finish-restart', name, holder, true, actual);
    },
    remove: (name, options) => remove(name, false, options),
    forceRemove: (name, options) => remove(name, true, options),
    async get(name) {
      validateInstanceName(name);
      return inventory(name);
    },
    async list() {
      const entries = parseProviderJson(await fs('list', ''));
      if (!Array.isArray(entries)) throw new TypeError('Invalid bare inventory');
      const pods: PodInfo[] = [];
      for (const name of entries as unknown[]) {
        if (typeof name !== 'string') throw new TypeError('Invalid bare inventory name');
        // Non-label entries, including staging paths, are outside the inventory.
        if (!isPodName(name)) continue;
        const observed = await inventory(name);
        if (observed) pods.push(observed);
      }
      return pods;
    },
    async exec(name, [command, ...args], settings) {
      validateInstanceName(name);
      if (
        !command ||
        command.startsWith('-') ||
        [command, ...args].some((arg) => arg.includes('\0'))
      ) {
        throw new TypeError('Invalid guest command');
      }
      return runPrioritized(node, root, name, [command, ...args], settings);
    },
    async setMetadata(name, entries) {
      validateInstanceName(name);
      const pairs = Object.entries(entries);
      if (
        pairs.some(
          ([key, value]) =>
            !key || key.startsWith('-') || key.includes('=') || typeof value !== 'string',
        )
      ) {
        throw new TypeError('Invalid metadata');
      }
      if (pairs.length === 0) return;
      await fs('metadata', name, [], JSON.stringify(Object.fromEntries(pairs)));
    },
    async samples(name) {
      validateInstanceName(name);
      const encoded = await fs('sample', name);
      const bytes = Number(/^(\d+)\n$/.exec(encoded)?.[1]);
      return Number.isSafeInteger(bytes) ? { diskBytes: { workspace: bytes } } : {};
    },
    capabilities() {
      return platform === 'macos' ? ['nice', bareMacosBackground] : ['nice'];
    },
    /** Bare providers expose no asynchronous provider operations to poll. */
    pendingOperations(name) {
      return isPodName(name)
        ? Promise.resolve({ pending: false, skipped: 0 })
        : Promise.reject(new TypeError('Invalid bare pod name'));
    },
    async export(name, archive) {
      validateInstanceName(name);
      const target = archivePath(archive);
      await fs('export', name, [target]);
    },
    async import(archive, name, storage) {
      validateInstanceName(name);
      const source = archivePath(archive);
      if (storage !== suppliedRoot) throw markLibraryError(new BareStorageError());
      const holder = randomUUID();
      const receipt = await fs('prepare-import', name, [source, randomUUID()], undefined, holder);
      const [status, identity] = receipt.trimEnd().split('\n');
      if (status !== 'running' && status !== 'stopped') {
        throw markLibraryError(new BareLockError(bareLockPath(root, name)));
      }
      const actual = preparedIdentity(name, identity);
      await finishFenced('finish-import', name, holder, status === 'running', actual);
    },
    async apply(name, request) {
      validateInstanceName(name);
      return applySettings(platform, request, async (key, value) => {
        await fs('setting', name, [key], JSON.stringify(value ?? null));
      });
    },
  };
  /** Preflight errors occur before the management request. */
  function classify<A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) {
    return wrapMutation(
      `bare.${name}`,
      (_boundary, ...args: A) => fn(...args),
      (error): error is Error =>
        isProviderError(error) ||
        error instanceof StartRefusedError ||
        error instanceof PodReplacedError ||
        error instanceof BareLockError ||
        error instanceof BareJournalError ||
        error instanceof BareDrainRefusedError ||
        error instanceof BareQuarantineError ||
        error instanceof BarePythonVersionError ||
        error instanceof BareUnsupportedError ||
        error instanceof BareStorageError,
    );
  }
  driver.create = classify('create', driver.create.bind(driver));
  driver.launch = classify('launch', driver.launch.bind(driver));
  driver.start = classify('start', driver.start.bind(driver));
  driver.stop = classify('stop', driver.stop.bind(driver));
  driver.forceStop = classify('forceStop', driver.forceStop.bind(driver));
  driver.pause = classify('pause', driver.pause.bind(driver));
  driver.resume = classify('resume', driver.resume.bind(driver));
  driver.restart = classify('restart', driver.restart.bind(driver));
  driver.remove = classify('remove', driver.remove.bind(driver));
  driver.forceRemove = classify('forceRemove', driver.forceRemove.bind(driver));
  driver.apply = classify('apply', driver.apply.bind(driver));
  driver.setMetadata = classify('setMetadata', driver.setMetadata.bind(driver));
  driver.export = classify('export', driver.export.bind(driver));
  driver.import = classify('import', driver.import.bind(driver));
  return driver;
}

/** Check parser ownership, then persist each supported set or clear independently. */
async function applySettings(
  platform: 'macos' | 'linux',
  request: ParsedApplyRequest,
  update: (key: 'nice' | 'background', value: JsonScalar | undefined) => Promise<void>,
) {
  const empty = parseApplyResult({});
  if (!empty.ok) throw new Error(empty.error);
  isApplyResultForRequest(empty.value, request);
  const unsupported: SettingResult = { status: 'unsupported', reason: 'No exact bare setting' };

  async function setting(
    key: 'nice' | 'background',
    action: SettingRequest<JsonScalar>,
  ): Promise<SettingResult> {
    if (action.action === 'set' && !supportsBareSetting(platform, key, action.value)) {
      return unsupported;
    }
    await update(key, action.action === 'set' ? action.value : undefined);
    return { status: 'configured-only', reason: 'Stored for later command admission' };
  }

  const extensions = Object.create(null) as Record<string, SettingResult>;
  for (const [key, action] of Object.entries(request.extensions ?? {})) {
    if (!action || action.action === 'leave') continue;
    extensions[key] =
      platform === 'macos' && key === bareMacosBackground
        ? await setting('background', action)
        : unsupported;
  }
  const result: ApplyResult = {
    ...(request.memoryMax && request.memoryMax.action !== 'leave' && { memoryMax: unsupported }),
    ...(request.cpuWeight && request.cpuWeight.action !== 'leave' && { cpuWeight: unsupported }),
    ...(request.nice &&
      request.nice.action !== 'leave' && { nice: await setting('nice', request.nice) }),
    ...(Object.keys(extensions).length && { extensions }),
  };
  const parsed = parseApplyResult(result);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}
