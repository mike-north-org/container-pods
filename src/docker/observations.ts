/** Read-only Docker counters and static provider limits. */
import { types } from 'node:util';
import {
  PodReplacedError,
  type PodIdentityOptions,
  type PodDriver,
  type PodSample,
} from '../pod-driver.js';
import { isPodName } from '../pod-name.js';
import { bindScope, DockerUnsupportedError, type Scope } from './scope.js';
import { dispatch, DockerTransportError, option } from './transport.js';
import { wrapMutation } from '../invocation-boundary.js';
import { markLibraryError } from '../error-ownership.js';

/** CPU travels as decimal text because JSON numbers can lose nanoseconds. */
function sample(value: unknown): PodSample {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DockerTransportError();
  const result: { cpuNanoseconds?: bigint; memoryBytes?: number } = {};
  for (const [key, n] of Object.entries(value as Record<string, unknown>)) {
    if (
      key === 'cpu' &&
      typeof n === 'string' &&
      /^[1-9][0-9]{0,19}$/.test(n) &&
      BigInt(n) < 2n ** 64n
    )
      result.cpuNanoseconds = BigInt(n);
    else if (key === 'memory' && typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) {
      if (n) result.memoryBytes = n;
    } else throw new DockerTransportError();
  }
  return result;
}

interface DockerSamples {
  /** Select the named publication under its lock, optionally requiring its full
   * instance ID. Missing or replaced selections with an expected ID raise
   * PodReplacedError. Report cumulative CPU nanoseconds and charged memory
   * including file cache. Omit zero sentinels and unavailable measurements.
   * Stopped, paused, no-stats and unproven process lifetimes yield empty samples.
   * Inconsistent identity, malformed observations and transport failures reject.
   */
  samples(name: string, options?: PodIdentityOptions): Promise<PodSample>;
}

/**
 * Sample a single running publication under its shared name lock. The caller
 * keeps the daemon socket and state root stable. Charged memory includes cache.
 * Created, paused and exited pods return empty samples. An all-zero CPU
 * counter cannot distinguish an absent measurement on this Engine.
 * Missing counters cannot establish inactivity. Capabilities describe mechanisms
 * independently of host support. Archives lack completeness evidence.
 * @internal
 */
export function dockerObservations(
  input: Scope,
): DockerSamples & Pick<PodDriver, 'capabilities' | 'export' | 'import'> {
  const { base, connection } = bindScope(input);
  return {
    async samples(name, options) {
      if (!isPodName(name)) throw TypeError('Invalid Docker pod name');
      if (options !== undefined && (typeof options !== 'object' || types.isProxy(options)))
        throw TypeError('Invalid Docker identity options');
      let expected: string | undefined;
      if (options !== undefined && 'expectedInstanceId' in options) {
        const id = option(options, 'expectedInstanceId');
        if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id))
          throw TypeError('Invalid Docker instance ID');
        expected = id;
      }
      const result = await dispatch(connection, { ...base, action: 'samples', name, expected });
      if (result === 'unsupported') throw new DockerUnsupportedError();
      if (
        expected &&
        result &&
        typeof result === 'object' &&
        Object.keys(result).length === 1 &&
        'replaced' in result
      ) {
        const actual = result.replaced;
        if (
          actual === null ||
          (typeof actual === 'string' && /^[0-9a-f]{64}$/.test(actual) && actual !== expected)
        )
          throw new PodReplacedError(expected, actual ?? undefined);
      }
      return sample(result);
    },
    capabilities: () => ['pause', 'memory-cap'],
    export: wrapMutation(
      'docker.export',
      () =>
        Promise.reject(
          markLibraryError(
            new DockerUnsupportedError('Docker export cannot verify archive completeness'),
          ),
        ),
      (error): error is Error => error instanceof DockerUnsupportedError,
    ),
    import: wrapMutation(
      'docker.import',
      () =>
        Promise.reject(
          markLibraryError(new DockerUnsupportedError('Docker archive import is unsupported')),
        ),
      (error): error is Error => error instanceof DockerUnsupportedError,
    ),
  };
}
