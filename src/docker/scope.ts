/** Narrow inventory and metadata operations bound to one trusted node and namespace. */
import { types } from 'node:util';
import { isPodName } from '../pod-name.js';
import {
  PodReplacedError,
  type PodIdentityOptions,
  type PodDriver,
  type PodInfo,
} from '../pod-driver.js';
import {
  dockerFrameLimit,
  dispatch,
  nodePath,
  option,
  type DockerConnection,
} from './transport.js';
import { markLibraryError } from '../error-ownership.js';
import { dockerMutation } from './mutation.js';
import { isExecutorRejection, observeInput } from '../invocation-boundary.js';

/** Explicit node authority. The caller serializes lifecycle and fences uncertain writes. @internal */
export interface Scope extends DockerConnection {
  /** Existing private directory bound to each managed container at creation. */
  stateDirectory: string;
  /** Logical partition of the daemon's physical names. */
  namespace: string;
  /** Expected identity from node inspection. */
  daemonId: string;
  /** Trusted node executable for direct peer comparison. */
  dockerd?: string;
  /**
   * Reassert local exclusive control and quiescence for each dispatch.
   * Serialize grants with outstanding execs. An indeterminate exec makes its
   * publication non-quiescent even after PID 1 exits and ExecIDs clears.
   * A grant issued earlier cannot cover it. Withhold start, restart and
   * resume until reconciled, then issue a fresh grant.
   * Thrown errors are preserved as the cause of a not-applied failure.
   * Their diagnostics belong to the caller and may appear in logs.
   */
  authorize?: (name: string) => false | { local: boolean; exclusive: boolean; quiescent: boolean };
}

function check(value: unknown): asserts value {
  if (!value) throw new TypeError('Invalid Docker scope data');
}

/** Snapshot one optional publication ID before calling any grant. @internal */
export function expected(options?: PodIdentityOptions) {
  if (options === undefined) return undefined;
  check(typeof options === 'object' && !types.isProxy(options));
  if (!('expectedInstanceId' in options)) return undefined;
  const id = option(options, 'expectedInstanceId');
  check(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id));
  return id;
}

/** Project the shared lock's verified mismatch without trusting extra fields. @internal */
export function checkSelection(result: unknown, id?: string) {
  if (
    id &&
    result &&
    typeof result === 'object' &&
    Object.keys(result).length === 1 &&
    Object.hasOwn(result, 'replaced')
  ) {
    const actual = option(result, 'replaced');
    if (
      actual === null ||
      (typeof actual === 'string' && /^[a-f0-9]{64}$/.test(actual) && actual !== id)
    )
      throw markLibraryError(new PodReplacedError(id, actual ?? undefined));
  }
}

/** Snapshot literal string entries before admission without invoking getters. @internal */
export function metadataPairs(entries: unknown): [string, string][] {
  check(
    typeof entries === 'object' &&
      entries !== null &&
      !types.isProxy(entries) &&
      !Array.isArray(entries) &&
      (Object.getPrototypeOf(entries) === Object.prototype ||
        Object.getPrototypeOf(entries) === null),
  );
  return Reflect.ownKeys(entries).map((key) => {
    check(typeof key === 'string');
    const value = option(entries, key);
    check(typeof value === 'string' && !/\p{Cs}/u.test(key) && !/\p{Cs}/u.test(value));
    return [key, value];
  });
}

/** The complete namespace cannot fit in one bounded Engine or helper response. @beta */
export class DockerInventoryLimitError extends Error {
  /** Report an oversized inventory without publishing a partial list. */
  constructor() {
    super('Docker inventory exceeds the response limit');
    this.name = 'DockerInventoryLimitError';
  }
}

/** Reserve half of the response cap for fields outside the metadata. @internal */
export function checkMetadataSize(entries: string[][]) {
  const label = JSON.stringify(Object.fromEntries(entries));
  const encoded = JSON.stringify(label).replace(/[<>&\u2028\u2029]/gu, '\\u0000');
  if (
    Math.max(Buffer.byteLength(encoded), Buffer.byteLength(JSON.stringify(entries))) >
    dockerFrameLimit / 2
  )
    throw new RangeError('Docker metadata exceeds the response budget');
}

type ScopedMethods = {
  /** Docker labels belong to a single Engine-assigned container ID. */
  readonly kind: 'docker';
  /** Read only immutable creation labels, independent of subsequent metadata writes. */
  observeCreation(name: string, options?: PodIdentityOptions): Promise<PodInfo | undefined>;
} & {
  [K in 'get' | 'pendingOperations' | 'setMetadata']: (
    ...args: [...Parameters<PodDriver[K]>, options?: PodIdentityOptions]
  ) => ReturnType<PodDriver[K]>;
} & Pick<PodDriver, 'list'>;

/** Pairs preserve arbitrary metadata keys through the compact JSON receipt. */
function pod(value: unknown, expectedName?: string, expectedId?: string): PodInfo {
  const name = option(value, 'name'),
    instanceId = option(value, 'instanceId'),
    rawStatus = option(value, 'rawStatus'),
    pairs = option(value, 'metadata');
  check(
    isPodName(name) &&
      (!expectedName || expectedName === name) &&
      typeof instanceId === 'string' &&
      /^[a-f0-9]{64}$/.test(instanceId) &&
      typeof rawStatus === 'string' &&
      rawStatus.trim() &&
      Array.isArray(pairs),
  );
  const metadata: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const pair of pairs) {
    check(
      Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === 'string' &&
        typeof pair[1] === 'string' &&
        !Object.hasOwn(metadata, pair[0]),
    );
    metadata[pair[0]] = pair[1];
  }
  // A valid observation cannot supersede the caller's publication fence.
  if (expectedId !== undefined && expectedId !== instanceId)
    throw markLibraryError(new PodReplacedError(expectedId, instanceId));
  const status =
    rawStatus === 'running'
      ? 'running'
      : rawStatus === 'paused'
        ? 'frozen'
        : rawStatus === 'created' || rawStatus === 'exited'
          ? 'stopped'
          : 'other';
  // The immutable label and the full ID come from the same verified inspect.
  return { name, instanceId, creationInstanceId: instanceId, rawStatus, status, metadata };
}

/** No current authority or node proof permits this operation. @beta */
export class DockerUnsupportedError extends Error {}
/** Publication may have completed. Observe and reconcile before granting another write. @beta */
export class DockerIndeterminateError extends Error {}
/** Require a fresh synchronous decision after any asynchronous admission. @internal */
export function requireAuthority(authorize: Scope['authorize'], name: string, dockerd?: string) {
  const grant = observeInput(() => authorize?.(name));
  if (
    !dockerd ||
    !grant ||
    !['local', 'exclusive', 'quiescent'].every((key) =>
      observeInput(() => Object.getOwnPropertyDescriptor(grant, key)?.value === true),
    )
  )
    throw markLibraryError(new DockerUnsupportedError());
}

/** Bind immutable connection inputs before any observation or mutation. @internal */
export function bindScope(input: Scope) {
  const namespace = option(input, 'namespace'),
    daemonId = option(input, 'daemonId'),
    authorize = Object.hasOwn(input, 'authorize')
      ? (option(input, 'authorize') as Scope['authorize'])
      : undefined;
  check(
    isPodName(namespace) &&
      typeof daemonId === 'string' &&
      daemonId.trim() &&
      !/\p{Cs}/u.test(daemonId) &&
      (authorize === undefined || typeof authorize === 'function'),
  );
  const connection = {
    python: nodePath(input, 'python'),
    socket: nodePath(input, 'socket'),
    exec: option(input, 'exec') as DockerConnection['exec'],
    timeoutMs: option(input, 'timeoutMs') as number,
  };
  const base = {
    operation: 'scope' as const,
    stateDirectory: nodePath(input, 'stateDirectory'),
    namespace,
    daemonId,
    dockerd: Object.hasOwn(input, 'dockerd') ? nodePath(input, 'dockerd') : undefined,
  };
  return { connection, base, authorize };
}
/**
 * Inventory establishes identity under the private root identified by each container.
 * Callers serialize lifecycle changes and protect that root and its stable locks.
 * Metadata updates merge only mutable keys. Creation keys stay authoritative.
 * Negative pending evidence cannot clear an outstanding caller operation.
 * @internal
 */
export function dockerScope(input: Scope): ScopedMethods {
  const { connection, base, authorize } = bindScope(input);
  function run(action: string, name?: string, entries?: string[][], id?: string) {
    check(action === 'list' || isPodName(name));
    return dispatch(connection, { ...base, action, name, entries, expected: id });
  }
  async function read(action: 'get' | 'creation', name: string, o?: PodIdentityOptions) {
    const id = expected(o);
    const result = await run(action, name, undefined, id);
    checkSelection(result, id);
    return result === null ? undefined : pod(result, name, id);
  }
  return {
    kind: 'docker',
    get: (name, o) => read('get', name, o),
    observeCreation: (name, o) => read('creation', name, o),
    /** Rows are observed separately under per-name locks. If an Engine summary or
     * the complete reply exceeds 4 MiB, throw DockerInventoryLimitError without partial rows. */
    async list() {
      const result = await run('list');
      if (result === 'inventory-limit') throw new DockerInventoryLimitError();
      check(Array.isArray(result));
      const rows = result.map((value) => pod(value));
      check(
        new Set(rows.map((row) => row.name)).size === rows.length &&
          new Set(rows.map((row) => row.instanceId)).size === rows.length,
      );
      return rows;
    },
    async pendingOperations(name, o) {
      const id = expected(o);
      const result = await run('pending', name, undefined, id);
      checkSelection(result, id);
      check(typeof result === 'boolean');
      // The helper rejects inconclusive observations instead of skipping rows.
      return { pending: result, skipped: 0 };
    },
    setMetadata: dockerMutation(
      'docker.setMetadata',
      async (_boundary, name: string, entries: unknown, o?: PodIdentityOptions) => {
        const id = expected(o);
        check(isPodName(name));
        const pairs = metadataPairs(entries);
        requireAuthority(authorize, name, base.dockerd);
        // Reject the entire patch before a mutating dispatch. Include the
        // entries in the read frame so oversized patches fail before Exec.
        let target = id;
        if (pairs.length) {
          const baseline = await run('creation', name, pairs, id);
          checkSelection(baseline, id);
          if (baseline === 'unsupported') throw markLibraryError(new DockerUnsupportedError());
          const initial = pod(baseline, name, id);
          target = id ?? initial.instanceId;
          const count = option(baseline, 'creationCount');
          const raw = option(baseline, 'metadata');
          check(
            typeof count === 'number' &&
              Number.isSafeInteger(count) &&
              count >= 0 &&
              Array.isArray(raw) &&
              count <= raw.length,
          );
          const immutable = new Set((raw as string[][]).slice(0, count).map((pair) => pair[0]));
          for (const pair of pairs) {
            const key = pair[0];
            check(typeof key === 'string');
            if (immutable.has(key) && initial.metadata[key] !== pair[1])
              throw Error('Docker creation metadata is immutable');
          }
          checkMetadataSize(Object.entries({ ...initial.metadata, ...Object.fromEntries(pairs) }));
          requireAuthority(authorize, name, base.dockerd);
        }
        const result = await run('metadata', name, pairs, target).catch((error: unknown) => {
          if (isExecutorRejection(error)) throw error;
          if (error instanceof RangeError) throw error;
          throw markLibraryError(
            new DockerIndeterminateError('Docker metadata outcome is uncertain', { cause: error }),
          );
        });
        checkSelection(result, target);
        if (result === 'unsupported') throw markLibraryError(new DockerUnsupportedError());
        if (result === 'failed') throw Error('Docker metadata preflight failed');
        if (result !== true) throw markLibraryError(new DockerIndeterminateError());
      },
      (error): error is Error =>
        error instanceof PodReplacedError ||
        error instanceof DockerUnsupportedError ||
        error instanceof DockerIndeterminateError,
    ),
  };
}
