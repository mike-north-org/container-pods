/** Observations that let callers associate a named pod with their creation token. */
import type { PodDriver } from './pod-driver.js';

// Metadata added later can introduce a key that was absent at creation.
// Keep provenance scoped to the observed record, never to a reusable name.
type Metadata = Readonly<Record<string, string>>;
const originals = new WeakMap<Metadata, Metadata>();

/** Associate a merged observation with its immutable creation entries for get-only adapters. @internal */
export function recordCreationMetadata(merged: Metadata, initial: Metadata) {
  originals.set(merged, initial);
}

/** A point-in-time token comparison, absence, or an observation that could not be bound safely. */
export type CreationResolution =
  | { readonly status: 'absent' }
  | { readonly status: 'undecidable' }
  | { readonly status: 'matching' | 'different'; readonly instanceId?: string };

/**
 * Compare a caller-chosen token with the current pod. An observation can become
 * stale; callers must serialize lifecycle changes and use the observed instance
 * identity when fencing subsequent operations. Absence is only an observation:
 * a pending provider operation can publish later. Token reuse or subsequent
 * metadata changes can make a match ambiguous; the caller controls both.
 * Docker adapters returning merged metadata should retain the observed metadata
 * object. Copying its entries loses the distinction between original keys and
 * later additions. Creation keys themselves cannot be overwritten.
 * Bare observations require recorded creation provenance; older bare pods
 * without it cannot establish a match. Adapters must preserve the provider kind.
 * Bare committed-slot reads do not acquire or recover a writer's lock; concurrent
 * lifecycle changes can make the result undecidable or change it later.
 * LXD archives carry config tokens: after an LXD import a match does not prove
 * the original incarnation. A caller restoring an archive should stamp a fresh token.
 */
export async function resolveCreation(
  driver: Pick<PodDriver, 'get' | 'kind'> & {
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
  const metadata = originals.get(pod.metadata) ?? pod.metadata;
  const bare = driver.kind === 'bare-linux' || driver.kind === 'bare-macos';
  const provenanceMatches =
    pod.creationInstanceId === undefined ? !bare : pod.creationInstanceId === pod.instanceId;
  return {
    status:
      Object.hasOwn(metadata, key) && metadata[key] === value && provenanceMatches
        ? 'matching'
        : 'different',
    ...(pod.instanceId === undefined ? {} : { instanceId: pod.instanceId }),
  };
}
