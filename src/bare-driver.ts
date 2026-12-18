/** Pod lifecycle and settings for host folders with no process isolation. */
import { posix } from 'node:path';
import { runBareCommand } from './bare/command.js';
import { BareStorageError, BareUnsupportedError } from './bare/error.js';
import { bareFilesystem } from './bare/filesystem.js';
import { validateBarePath } from './bare/path.js';
import { runPrioritized } from './bare/priority.js';
import { supportsBareSetting } from './bare/setting.js';
import { parseBareState, type BareState } from './bare/state.js';
import type { Exec } from './exec.js';
import { StartRefusedError, type PodDriver, type PodInfo } from './pod-driver.js';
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

/** Node dependencies and the admission fence for a bare workspace provider. */
export interface BareDriverOptions {
  /** Executes on the selected host, with Node.js, native prioritization tools and BSD tar. */
  readonly exec: Exec;
  /** Existing, caller-owned absolute directory. Commands run in `<root>/<name>/workspace`. */
  readonly root: string;
  /** Authorizes creating or reopening running admission for a name. */
  readonly startFence: (name: string) => boolean | Promise<boolean>;
}

/**
 * macOS boolean extension key. True applies taskpolicy(8)'s background mark;
 * false removes the mark, and clear removes the requirement. The kernel
 * lowers scheduling priority, throttles I/O and favors efficiency cores on
 * Apple Silicon. This is a scheduling policy with no core-affinity or resource
 * guarantee. See taskpolicy(8) and getpriority(2).
 */
export const bareMacosBackground = 'background';

/**
 * A bare pod provides no isolation or resource limits. Commands run with the
 * host user's access and the workspace as their working directory. Start opens
 * command admission. Stop, forceStop and restart do not signal commands that
 * already started, and stop's timeout does not wait for processes to exit.
 *
 * Callers serialize operations for each name (including command admission
 * against stop/removal), control the root and archive paths, and keep managed
 * paths free of mounts and external changes to their layout during operations.
 */
export interface BareDriver extends PodDriver {
  /** Discriminates the host command and prioritization semantics. */
  readonly kind: 'bare-macos' | 'bare-linux';
}

/** Create a macOS host-folder provider. A bare pod provides no isolation. */
export function createBareMacosDriver(options: BareDriverOptions): BareDriver {
  return createBareDriver('macos', options);
}

/** Create a Linux host-folder provider. A bare pod provides no isolation. */
export function createBareLinuxDriver(options: BareDriverOptions): BareDriver {
  return createBareDriver('linux', options);
}

/** A bare pod name must identify just one directory entry. */
function validateInstanceName(name: string): void {
  if (!isPodName(name)) throw new TypeError('Invalid bare pod name');
}

/** Resolve syntax on the caller without changing which node owns the path. */
function nodePath(path: string): string {
  validateBarePath(path);
  return posix.normalize(path).replace(/\/$/, '') || '/';
}

/** The archive operand names a file, including when the destination is absent. */
function archivePath(path: string): string {
  const absolute = nodePath(path);
  if (path.endsWith('/')) throw new TypeError('Invalid archive file path');
  return absolute;
}

/** A directory returned by the filesystem executor must be a single path value. */
function stagedPath(stdout: string): string {
  const path: unknown = JSON.parse(stdout);
  if (typeof path !== 'string') throw new TypeError('Invalid staging path');
  return nodePath(path);
}

/** Project only the observations supported by the provider. */
function info(name: string, state: BareState): PodInfo {
  return { name, status: state.status, rawStatus: state.status, metadata: state.metadata };
}

/** Build the host-independent driver around the selected command semantics. */
function createBareDriver(
  platform: 'macos' | 'linux',
  { exec, root: suppliedRoot, startFence }: BareDriverOptions,
): BareDriver {
  const root = nodePath(suppliedRoot);
  const fs = bareFilesystem(exec, root);
  const place = (name: string) => posix.join(root, name);
  const workspace = (name: string) => posix.join(place(name), 'workspace');
  const checked = (command: string, args: readonly string[]) =>
    runBareCommand(exec, { command, args, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
  const tar = platform === 'macos' ? '/usr/bin/tar' : '/usr/bin/bsdtar';
  // Exclude host-specific metadata, including filesystem flags that could
  // prevent cleanup. Keep tar's default path and symlink safety checks.
  const tarMetadata = ['--no-mac-metadata', '--no-fflags', '--no-xattrs', '--no-acls'];

  const fence = async (name: string): Promise<void> => {
    if (!(await startFence(name))) throw new StartRefusedError(name);
  };
  const read = async (name: string): Promise<BareState | undefined> => {
    const encoded = await fs('read', name);
    if (encoded === '') return undefined;
    const state: unknown = JSON.parse(encoded);
    if (typeof state !== 'string') throw new TypeError('Invalid state response');
    return parseBareState(state, platform);
  };
  const requireState = async (name: string): Promise<BareState> => {
    const state = await read(name);
    if (!state) throw new Error(`Bare pod does not exist: ${name}`);
    return state;
  };
  const write = async (name: string, path: string, state: BareState): Promise<void> => {
    await fs('write', name, [path], JSON.stringify(state));
  };

  // A successfully published staging path has already been renamed away.
  // Preserve both failures when an operation and its cleanup fail.
  const stageAndPublish = async (
    name: string,
    stage: string,
    publish: () => Promise<unknown>,
  ): Promise<void> => {
    try {
      await publish();
    } catch (failure) {
      try {
        await fs('remove', name, [stage]);
      } catch (cleanupFailure) {
        throw new AggregateError([failure, cleanupFailure], 'Bare staging cleanup failed', {
          cause: cleanupFailure,
        });
      }
      throw failure;
    }
  };

  const create = async (image: string, name: string, status: BareState['status']) => {
    const stage = stagedPath(await fs('stage-pod', name, [image]));
    await stageAndPublish(name, stage, async () => {
      await fs('copy', name, [stage, image]);
      await write(name, stage, { status, metadata: {} });
      await fs('publish-pod', name, [stage]);
    });
  };
  const start = async (name: string): Promise<void> => {
    validateInstanceName(name);
    await fence(name);
    const state = await requireState(name);
    if (state.status === 'running') throw new Error(`Bare pod is already running: ${name}`);
    await write(name, place(name), { ...state, status: 'running' });
  };
  const close = async (name: string): Promise<void> => {
    validateInstanceName(name);
    const state = await requireState(name);
    if (state.status === 'running') {
      await write(name, place(name), { ...state, status: 'stopped' });
    }
  };
  const remove = async (name: string, force: boolean): Promise<void> => {
    validateInstanceName(name);
    const state = await requireState(name);
    if (!force && state.status === 'running') {
      throw new Error(`Cannot remove running bare pod: ${name}`);
    }
    await fs('remove', name, [place(name)]);
  };

  return {
    kind: platform === 'macos' ? 'bare-macos' : 'bare-linux',
    async create(image, name) {
      validateInstanceName(name);
      await create(nodePath(image), name, 'stopped');
    },
    async launch(image, name) {
      validateInstanceName(name);
      const source = nodePath(image);
      await fence(name);
      await create(source, name, 'running');
    },
    start,
    async stop(name, { timeoutSeconds }) {
      if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds <= 0) {
        throw new TypeError('Invalid stop timeout');
      }
      await close(name);
    },
    forceStop: close,
    pause() {
      return Promise.reject(new BareUnsupportedError('pause'));
    },
    resume() {
      return Promise.reject(new BareUnsupportedError('resume'));
    },
    async restart(name) {
      await close(name);
      await start(name);
    },
    remove: (name) => remove(name, false),
    forceRemove: (name) => remove(name, true),
    async get(name) {
      validateInstanceName(name);
      const state = await read(name);
      return state && info(name, state);
    },
    async list() {
      const entries: unknown = JSON.parse(await fs('list', ''));
      if (!Array.isArray(entries)) throw new TypeError('Invalid bare inventory');
      const pods: PodInfo[] = [];
      for (const name of entries as unknown[]) {
        if (typeof name !== 'string') throw new TypeError('Invalid bare inventory name');
        // Non-label entries, including staging paths, are outside the inventory.
        if (!isPodName(name)) continue;
        const state = await read(name);
        if (state) pods.push(info(name, state));
      }
      return pods;
    },
    async exec(name, [command, ...args], settings) {
      validateInstanceName(name);
      if (!command || command.startsWith('-')) throw new TypeError('Invalid guest command');
      const state = await requireState(name);
      if (state.status !== 'running') throw new Error(`Bare pod is not running: ${name}`);
      return runPrioritized(exec, platform, state, workspace(name), [command, ...args], settings);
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
      const state = await requireState(name);
      await write(name, place(name), { ...state, metadata: { ...state.metadata, ...entries } });
    },
    async samples(name) {
      validateInstanceName(name);
      await requireState(name);
      // Physical disk blocks in the workspace only. du does not dereference
      // symlinks and an incomplete traversal does not produce a sample.
      const result = await exec({
        command: '/usr/bin/du',
        args: ['-Pskx', '--', workspace(name)],
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      });
      const bytes = Number(/^(\d+)\t/.exec(result.stdout)?.[1]) * 1024;
      return result.exitCode === 0 && Number.isSafeInteger(bytes)
        ? { diskBytes: { workspace: bytes } }
        : {};
    },
    capabilities() {
      return platform === 'macos' ? ['nice', bareMacosBackground] : ['nice'];
    },
    /** Bare providers expose no asynchronous provider operations to poll. */
    pendingOperations(name) {
      return isPodName(name)
        ? Promise.resolve(false)
        : Promise.reject(new TypeError('Invalid bare pod name'));
    },
    async export(name, archive) {
      validateInstanceName(name);
      const target = archivePath(archive);
      await requireState(name);
      const stage = stagedPath(await fs('stage-archive', name, [target]));
      await stageAndPublish(name, stage, async () => {
        await checked(tar, [
          '-c',
          '--format',
          'pax',
          ...tarMetadata,
          '-f',
          stage,
          '-C',
          place(name),
          '--',
          'workspace',
          'state.json',
        ]);
        await fs('publish-archive', name, [stage, target]);
      });
    },
    async import(archive, name, storage) {
      validateInstanceName(name);
      const source = archivePath(archive);
      if (storage !== suppliedRoot) throw new BareStorageError();
      const stage = stagedPath(await fs('stage-pod', name));
      await stageAndPublish(name, stage, async () => {
        await checked(tar, [
          '-xp',
          '--no-same-owner',
          '--keep-old-files',
          ...tarMetadata,
          '-f',
          source,
          '-C',
          stage,
        ]);
        const state = parseBareState(await fs('read-stage', name, [stage]), platform);
        if (state.status === 'running') await fence(name);
        await fs('publish-pod', name, [stage]);
      });
    },
    async apply(name, request) {
      validateInstanceName(name);
      return applySettings(
        platform,
        request,
        () => requireState(name),
        (state) => write(name, place(name), state),
      );
    },
  };
}

/** Check parser ownership, then persist each supported set or clear independently. */
async function applySettings(
  platform: 'macos' | 'linux',
  request: ParsedApplyRequest,
  read: () => Promise<BareState>,
  write: (state: BareState) => Promise<void>,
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
    try {
      // JSON omits an undefined priority, leaving later commands to inherit it.
      await write({ ...(await read()), [key]: action.action === 'set' ? action.value : undefined });
      return { status: 'configured-only', reason: 'Stored for later command admission' };
    } catch (error) {
      return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
  }

  const extensions = Object.create(null) as Record<string, SettingResult>;
  for (const [key, action] of Object.entries(request.extensions ?? {})) {
    if (!action || action.action === 'leave') continue;
    extensions[key] =
      platform === 'macos' && key === bareMacosBackground
        ? await setting(bareMacosBackground, action)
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
