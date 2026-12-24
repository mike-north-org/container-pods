/** Read-only Docker counters and static provider limits. */
import type { PodDriver, PodSample } from '../pod-driver.js';
import { isPodName } from '../pod-name.js';
import { bindScope, DockerUnsupportedError, type Scope } from './scope.js';
import { dispatch, DockerTransportError } from './transport.js';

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
    else if (key === 'memory' && typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
      result.memoryBytes = n;
    else throw new DockerTransportError();
  }
  return result;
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
): Pick<PodDriver, 'samples' | 'capabilities' | 'export' | 'import'> {
  const { base, connection } = bindScope(input);
  return {
    async samples(name) {
      if (!isPodName(name)) throw TypeError('Invalid Docker pod name');
      return sample(await dispatch(connection, { ...base, action: 'samples', name }));
    },
    capabilities: () => ['pause', 'memory-cap'],
    export: () =>
      Promise.reject(
        new DockerUnsupportedError('Docker export cannot verify archive completeness'),
      ),
    import: () =>
      Promise.reject(new DockerUnsupportedError('Docker archive import is unsupported')),
  };
}
