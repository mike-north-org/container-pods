/** Narrow inventory and metadata operations bound to one trusted node and namespace. */
import { types } from 'node:util';
import { isPodName } from '../pod-name.js';
import type { PodDriver, PodInfo } from '../pod-driver.js';
import { dispatch, nodePath, option, type DockerConnection } from './transport.js';

/** Explicit node authority. The caller serializes lifecycle and fences uncertain writes. @internal */
interface Scope extends DockerConnection {
  /** Existing private directory shared by every writer. */
  stateDirectory: string;
  /** Logical partition of the daemon's physical names. */
  namespace: string;
  /** Expected identity from node inspection. */
  daemonId: string;
  /** Attests exclusive management on a stable local Linux Engine. */
  exclusive: boolean;
}

function check(value: unknown): asserts value {
  if (!value) throw new TypeError('Invalid Docker scope data');
}

/** Pairs preserve arbitrary metadata keys through the compact JSON receipt. */
function pod(value: unknown, expected?: string): PodInfo {
  const name = option(value, 'name'),
    instanceId = option(value, 'instanceId'),
    rawStatus = option(value, 'rawStatus'),
    pairs = option(value, 'metadata');
  check(
    isPodName(name) &&
      (!expected || expected === name) &&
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
  const status =
    rawStatus === 'running'
      ? 'running'
      : rawStatus === 'paused'
        ? 'frozen'
        : rawStatus === 'created' || rawStatus === 'exited'
          ? 'stopped'
          : 'other';
  return { name, instanceId, rawStatus, status, metadata };
}

/** Bind immutable connection inputs before any observation or mutation. @internal */
export function dockerScope(
  input: Scope,
): Pick<PodDriver, 'get' | 'list' | 'pendingOperations' | 'setMetadata'> {
  const namespace = option(input, 'namespace'),
    daemonId = option(input, 'daemonId'),
    exclusive = option(input, 'exclusive');
  check(
    isPodName(namespace) &&
      typeof daemonId === 'string' &&
      daemonId.trim() &&
      !/\p{Cs}/u.test(daemonId) &&
      typeof exclusive === 'boolean',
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
    exclusive,
  };
  function run(action: string, name?: string, entries?: string[][]) {
    check(action === 'list' || isPodName(name));
    return dispatch(connection, { ...base, action, name, entries });
  }
  return {
    async get(name) {
      const result = await run('get', name);
      return result === null ? undefined : pod(result, name);
    },
    async list() {
      const result = await run('list');
      check(Array.isArray(result));
      const rows = result.map((value) => pod(value));
      check(
        new Set(rows.map((row) => row.name)).size === rows.length &&
          new Set(rows.map((row) => row.instanceId)).size === rows.length,
      );
      return rows;
    },
    async pendingOperations(name) {
      const result = await run('pending', name);
      check(typeof result === 'boolean');
      // The helper rejects inconclusive observations instead of skipping rows.
      return { pending: result, skipped: 0 };
    },
    async setMetadata(name, entries: unknown) {
      check(
        exclusive &&
          typeof entries === 'object' &&
          entries !== null &&
          !types.isProxy(entries) &&
          !Array.isArray(entries) &&
          (Object.getPrototypeOf(entries) === Object.prototype ||
            Object.getPrototypeOf(entries) === null),
      );
      const pairs = Reflect.ownKeys(entries).map((key) => {
        check(typeof key === 'string');
        const value = option(entries, key);
        check(typeof value === 'string' && !/\p{Cs}/u.test(key) && !/\p{Cs}/u.test(value));
        return [key, value];
      });
      check((await run('metadata', name, pairs)) === true);
    },
  };
}
