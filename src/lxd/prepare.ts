/** Create explicitly requested node resources without changing existing resources. */
import type { Exec } from '../exec.js';
import { providerError, type MutationOutcome } from '../mutation-error.js';
import { finalizeMutationFailure, mutationCheckpoint } from '../invocation-boundary.js';
import { isParsedNodeProfile, type ParsedNodeProfile } from '../node-profile.js';
import { lxdDeadlineContext } from './deadline.js';

/** Resource categories used in preparation outcomes. @public */
export type PrepareKind = 'projects' | 'storagePools' | 'networks' | 'profiles';
/** A resource created by LXD as a consequence of a requested creation. @public */
export interface ImplicitResource {
  /** Category of resource created as a side effect. */
  readonly kind: 'profile';
  /** Provider-assigned name of the implicit resource. */
  readonly name: 'default';
}
/** Conflict is read-only; created-mismatch and created-unverified acknowledge a create before verification failed. @public */
export type PrepareOutcome =
  | {
      /** Resource category being prepared. */
      readonly kind: PrepareKind;
      /** Requested resource name. */
      readonly name: string;
      /** Whether the resource was created or already present. */
      readonly status: 'created' | 'present';
      /** Additional resources created as a consequence. */
      readonly alsoCreated?: readonly ImplicitResource[];
    }
  | {
      /** Resource category being prepared. */
      readonly kind: PrepareKind;
      /** Requested resource name. */
      readonly name: string;
      /** Whether an existing or newly created resource differs. */
      readonly status: 'conflict' | 'created-mismatch';
      /** Requested configuration paths with differing observations. */
      readonly differingKeys: readonly string[];
      /** Additional resources created as a consequence. */
      readonly alsoCreated?: readonly ImplicitResource[];
    }
  | {
      /** Resource category being prepared. */
      readonly kind: PrepareKind;
      /** Requested resource name. */
      readonly name: string;
      /** Whether creation failed or its result could not be verified. */
      readonly status: 'failed' | 'created-unverified';
      /** Description of the failure or missing verification. */
      readonly error: string;
      /** Dispatch evidence for this resource's attempted creation. */
      readonly outcome: MutationOutcome;
      /** Original error, when a creation or its verification did not complete. */
      readonly cause: unknown;
      /** Additional resources created as a consequence. */
      readonly alsoCreated?: readonly ImplicitResource[];
    };

/** Compare requested leaves only, preserving distinctions between absent and empty values. */
function differences(wanted: unknown, actual: unknown, prefix = ''): string[] {
  if (typeof wanted !== 'object' || wanted === null || Array.isArray(wanted))
    return wanted === actual ? [] : [prefix];
  if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) return [prefix];
  return Object.entries(wanted).flatMap(([key, value]) =>
    differences(value, (actual as Record<string, unknown>)[key], prefix ? `${prefix}.${key}` : key),
  );
}

/** LXD's IsTrue accepts these case-insensitive values.
 * @see https://github.com/canonical/lxd/blob/lxd-5.21.11/shared/util.go#L676-L687
 */
function isEnabled(value: unknown): boolean {
  return typeof value === 'string' && ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

/**
 * Results reflect what exists: read-back, not the pre-write refusal list,
 * determines success and reports rewritten keys as created-mismatch. The
 * pre-write checks refuse known rewrites on a best-effort basis. Existing
 * resources are never modified; callers serialize concurrent changes.
 */
export async function prepareLxd(
  exec: Exec,
  project: string,
  profile: ParsedNodeProfile,
): Promise<PrepareOutcome[]> {
  if (!isParsedNodeProfile(profile)) throw new TypeError('Expected parsed node profile');
  const results: PrepareOutcome[] = [];
  const context = lxdDeadlineContext.getStore();
  if (context) context.partial = results;
  const collections = [
    { kind: 'projects', path: '/1.0/projects', items: profile.projects ?? [] },
    { kind: 'storagePools', path: '/1.0/storage-pools', items: profile.storagePools ?? [] },
    {
      kind: 'networks',
      path: `/1.0/networks?project=${encodeURIComponent(project)}`,
      items: profile.networks ?? [],
    },
    {
      kind: 'profiles',
      path: `/1.0/profiles?project=${encodeURIComponent(project)}`,
      items: profile.profiles ?? [],
    },
  ] as const;
  for (const collection of collections) {
    for (const item of collection.items) {
      const checkpoint = mutationCheckpoint();
      const identity = { kind: collection.kind, name: item.name };
      const parse = (text: string): unknown => {
        try {
          return JSON.parse(text) as unknown;
        } catch (error) {
          throw providerError('Invalid LXD response', error);
        }
      };
      let alsoCreated: readonly ImplicitResource[] | undefined;
      let acknowledged = false;
      try {
        // These known generated values are refused before writes; read-back remains authoritative.
        // https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/network/driver_bridge.go#L94-L165
        // https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/network/driver_ovn.go#L2098-L2159
        if (
          collection.kind === 'networks' &&
          'type' in item &&
          item.type === 'bridge' &&
          (['ipv4.address', 'ipv6.address'].some(
            (key) =>
              Object.hasOwn(item.config, key) && ['', 'auto'].includes(item.config[key] ?? ''),
          ) ||
            item.config['fan.underlay_subnet'] === 'auto' ||
            (item.config['bridge.mode'] === 'fan' &&
              (item.config['fan.underlay_subnet'] === '' || item.config['ipv4.nat'] === '')) ||
            (item.config['bridge.mode'] !== 'fan' &&
              item.config['ipv4.nat'] === '' &&
              ['', 'auto'].includes(item.config['ipv4.address'] ?? '')))
        )
          throw new Error('Bridge configuration includes empty or auto values LXD would generate');
        if (
          collection.kind === 'networks' &&
          'type' in item &&
          item.type === 'ovn' &&
          item.config['ipv4.address'] === 'auto'
        )
          throw new Error('OVN auto address would be generated');
        if (collection.kind === 'networks' || collection.kind === 'profiles') {
          const feature =
            collection.kind === 'networks' ? 'features.networks' : 'features.profiles';
          const projectResponse = await exec({
            command: 'lxc',
            args: ['query', `/1.0/projects/${encodeURIComponent(project)}`],
          });
          if (projectResponse.exitCode !== 0)
            throw providerError('Project read failed', projectResponse.stderr);
          const data = parse(projectResponse.stdout);
          if (
            typeof data !== 'object' ||
            data === null ||
            !('config' in data) ||
            typeof data.config !== 'object' ||
            data.config === null
          )
            throw new Error('Invalid project configuration');
          const enabled: unknown = (data.config as Record<string, unknown>)[feature];
          if (project !== 'default' && !isEnabled(enabled))
            throw new Error(`${feature} is disabled or unavailable; LXD would use default`);
        }
        const separator = collection.path.includes('?') ? '&' : '?';
        const response = await exec({
          command: 'lxc',
          args: ['query', `${collection.path}${separator}recursion=1`],
        });
        if (response.exitCode !== 0)
          throw providerError('Resource listing failed', response.stderr);
        const listed = parse(response.stdout);
        if (!Array.isArray(listed)) throw new Error('Invalid resource listing');
        if (
          listed.some(
            (entry: unknown) =>
              typeof entry !== 'object' ||
              entry === null ||
              Array.isArray(entry) ||
              typeof (entry as Record<string, unknown>).name !== 'string',
          )
        )
          throw new Error('Invalid resource listing entry');
        const matches: unknown[] = listed.filter(
          (entry: unknown) =>
            typeof entry === 'object' &&
            entry !== null &&
            (entry as Record<string, unknown>).name === item.name,
        );
        if (matches.length > 1) throw new Error('Ambiguous resource listing');
        const isNew = matches.length === 0;
        if (isNew) {
          const request = {
            command: 'lxc',
            args: [
              'query',
              collection.path,
              '--request',
              'POST',
              '--data',
              JSON.stringify(item),
              '--wait',
            ],
          };
          const created = await exec(request);
          if (created.exitCode !== 0)
            throw providerError('Resource creation failed', created.stderr);
          acknowledged = true;
          if (
            collection.kind === 'projects' &&
            (Object.hasOwn(item.config, 'features.profiles')
              ? isEnabled(item.config['features.profiles'])
              : true)
          ) {
            const implicit = await exec({
              command: 'lxc',
              args: ['query', `/1.0/profiles/default?project=${encodeURIComponent(item.name)}`],
            });
            if (implicit.exitCode !== 0)
              throw providerError('Implicit profile read failed', implicit.stderr);
            const observed = parse(implicit.stdout);
            if (
              typeof observed !== 'object' ||
              observed === null ||
              !('name' in observed) ||
              observed.name !== 'default'
            )
              throw new Error('Implicit profile not found on read-back');
            alsoCreated = [{ kind: 'profile', name: 'default' }];
          }
        }
        const parts = collection.path.split('?');
        const readPath = `${parts[0] ?? ''}/${encodeURIComponent(item.name)}${parts[1] ? `?${parts[1]}` : ''}`;
        const read = await exec({ command: 'lxc', args: ['query', readPath] });
        if (read.exitCode !== 0) throw providerError('Resource read-back failed', read.stderr);
        const observed = parse(read.stdout);
        if (typeof observed !== 'object' || observed === null || Array.isArray(observed))
          throw new Error('Invalid resource read-back');
        const state = observed as Record<string, unknown>;
        const extra = alsoCreated ? { alsoCreated } : {};
        if (collection.kind === 'networks' && state.managed !== true) {
          results.push({
            ...identity,
            ...extra,
            status: acknowledged ? 'created-mismatch' : 'conflict',
            differingKeys: ['managed'],
          });
          continue;
        }
        if (
          (collection.kind === 'networks' || collection.kind === 'storagePools') &&
          state.status !== 'Created'
        )
          throw providerError('Resource not ready', state.status);
        const differingKeys = differences(item, observed);
        results.push(
          differingKeys.length
            ? {
                ...identity,
                ...extra,
                status: acknowledged ? 'created-mismatch' : 'conflict',
                differingKeys,
              }
            : { ...identity, ...extra, status: isNew ? 'created' : 'present' },
        );
      } catch (error) {
        const failure = finalizeMutationFailure(error, checkpoint);
        results.push({
          ...identity,
          ...(alsoCreated ? { alsoCreated } : {}),
          status: acknowledged ? 'created-unverified' : 'failed',
          error: 'Preparation failed',
          outcome: failure.outcome,
          cause: failure.cause,
        });
      }
    }
  }
  return results;
}
