/** Observations that let callers associate a named pod with their creation token. */
import type { PodDriver } from './pod-driver.js';

/** A point-in-time token comparison, absence, or an observation that could not be bound safely. @public */
export type CreationResolution =
  | {
      /** No pod was observed at the name. */
      readonly status: 'absent';
    }
  | {
      /** The observation cannot safely establish identity. */
      readonly status: 'undecidable';
    }
  | {
      /** Whether the observed creation token agrees with the supplied token. */
      readonly status: 'matching' | 'different';
      /** Observed incarnation identity, when available. */
      readonly instanceId?: string;
    };

/**
 * Compare a caller-chosen token with the current pod. An observation can become
 * stale; callers must serialize lifecycle changes and use the observed instance
 * identity when fencing subsequent operations. Absence is only an observation:
 * a pending provider operation can publish later. Token reuse or subsequent
 * metadata changes can make a match ambiguous; the caller controls both.
 * Bare observations require recorded creation provenance; older bare pods
 * without it cannot establish a match. Adapters must preserve the provider kind.
 * Bare committed-slot reads do not acquire or recover a writer's lock; concurrent
 * lifecycle changes can make the result undecidable or change it later.
 * LXD archives carry config tokens: after an LXD import a match does not prove
 * the original incarnation. A caller restoring an archive should stamp a fresh token.
 * @public
 */
export async function resolveCreation(
  driver: Pick<PodDriver, 'get' | 'kind'> & {
    /** Observe creation provenance when the provider supports it. */
    observeCreation?: (
      name: string,
    ) => Promise<import('./pod-driver.js').PodInfo | undefined | 'undecidable'>;
  },
  name: string,
  key: string,
  value: string,
): Promise<CreationResolution> {
  const pod = await (driver.observeCreation ? driver.observeCreation(name) : driver.get(name));
  if (pod === 'undecidable') return { status: 'undecidable' };
  if (!pod) return { status: 'absent' };
  const bare = driver.kind === 'bare-linux' || driver.kind === 'bare-macos';
  const provenanceMatches =
    pod.creationInstanceId === undefined ? !bare : pod.creationInstanceId === pod.instanceId;
  return {
    status:
      Object.hasOwn(pod.metadata, key) && pod.metadata[key] === value && provenanceMatches
        ? 'matching'
        : 'different',
    ...(pod.instanceId === undefined ? {} : { instanceId: pod.instanceId }),
  };
}
