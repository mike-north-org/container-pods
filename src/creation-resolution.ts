/** Observations that let callers associate a named pod with their creation token. */
import type { PodDriver } from './pod-driver.js';

/** A point-in-time token comparison and, when available, the observed incarnation. */
export type CreationResolution =
  | { readonly status: 'absent' }
  | { readonly status: 'matching' | 'different'; readonly instanceId?: string };

/**
 * Compare a caller-chosen token with the current pod. An observation can become
 * stale; callers must serialize lifecycle changes and use the observed instance
 * identity when fencing subsequent operations. Absence is only an observation:
 * a pending provider operation can publish later. Token reuse or subsequent
 * metadata changes can make a match ambiguous; the caller controls both.
 */
export async function resolveCreation(
  driver: Pick<PodDriver, 'get'>,
  name: string,
  key: string,
  value: string,
): Promise<CreationResolution> {
  const pod = await driver.get(name);
  if (!pod) return { status: 'absent' };
  return {
    status:
      Object.hasOwn(pod.metadata, key) && pod.metadata[key] === value ? 'matching' : 'different',
    ...(pod.instanceId === undefined ? {} : { instanceId: pod.instanceId }),
  };
}
