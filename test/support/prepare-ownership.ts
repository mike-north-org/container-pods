/** Translate preparation receipts into scoped cleanup ownership. */
import type { PrepareOutcome } from '../../src/index.js';

/** A resource created by this run; implicit profiles are removed with their project. */
export interface OwnedResource {
  readonly path: string;
  readonly name: string;
  readonly scope?: string;
  readonly implicit?: boolean;
}

/** Only acknowledged creations confer ownership; later presence does not. */
export function recordPreparationOwnership(
  owned: Map<string, OwnedResource>,
  outcomes: readonly PrepareOutcome[],
  project: string,
): void {
  const paths = {
    projects: '/1.0/projects',
    storagePools: '/1.0/storage-pools',
    networks: '/1.0/networks',
    profiles: '/1.0/profiles',
  } as const;
  const add = (item: OwnedResource): void => {
    owned.set(JSON.stringify([item.path, item.scope ?? null, item.name]), item);
  };
  for (const outcome of outcomes) {
    if (
      outcome.status === 'created' ||
      outcome.status === 'created-mismatch' ||
      outcome.status === 'created-unverified'
    ) {
      const scope =
        outcome.kind === 'profiles' || outcome.kind === 'networks' ? project : undefined;
      add({ path: paths[outcome.kind], name: outcome.name, ...(scope ? { scope } : {}) });
    }
    for (const resource of outcome.alsoCreated ?? []) {
      if (outcome.kind === 'projects')
        add({ path: '/1.0/profiles', name: resource.name, scope: outcome.name, implicit: true });
    }
  }
}
