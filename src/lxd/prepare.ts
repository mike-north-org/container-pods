/** Create explicitly requested node resources without changing existing resources. */
import type { Exec } from '../exec.js';
import { isParsedNodeProfile, type ParsedNodeProfile } from '../node-profile.js';

/** Outcome of preparing one resource. */
export type PrepareKind = 'projects' | 'storagePools' | 'networks' | 'profiles';
/** A resource created by LXD as a consequence of a requested creation. */
export interface ImplicitResource {
  readonly kind: 'profile';
  readonly name: 'default';
}
export type PrepareOutcome =
  | {
      readonly kind: PrepareKind;
      readonly name: string;
      readonly status: 'created' | 'present';
      readonly alsoCreated?: readonly ImplicitResource[];
    }
  | {
      readonly kind: PrepareKind;
      readonly name: string;
      readonly status: 'conflict';
      readonly differingKeys: readonly string[];
      readonly alsoCreated?: readonly ImplicitResource[];
    }
  | {
      readonly kind: PrepareKind;
      readonly name: string;
      readonly status: 'failed';
      readonly error: string;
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

/** Report every created object; existing resources are never modified. Created and present require a ready read-back matching every listed key. Callers serialize concurrent resource changes. */
export async function prepareLxd(
  exec: Exec,
  project: string,
  profile: ParsedNodeProfile,
): Promise<PrepareOutcome[]> {
  if (!isParsedNodeProfile(profile)) throw new TypeError('Expected parsed node profile');
  const results: PrepareOutcome[] = [];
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
      const identity = { kind: collection.kind, name: item.name };
      let alsoCreated: readonly ImplicitResource[] | undefined;
      try {
        if (
          collection.kind === 'networks' &&
          Object.entries(item.config).some(
            ([key, value]) =>
              value === 'auto' ||
              (value === 'none' && (key === 'ipv4.address' || key === 'ipv6.address')),
          )
        )
          throw new Error('Network configuration contains auto or normalized none');
        if (collection.kind === 'networks' || collection.kind === 'profiles') {
          const feature =
            collection.kind === 'networks' ? 'features.networks' : 'features.profiles';
          const projectResponse = await exec({
            command: 'lxc',
            args: ['query', `/1.0/projects/${encodeURIComponent(project)}`],
          });
          if (projectResponse.exitCode !== 0)
            throw new Error(projectResponse.stderr || 'Project read failed');
          const data: unknown = JSON.parse(projectResponse.stdout);
          if (
            typeof data !== 'object' ||
            data === null ||
            !('config' in data) ||
            typeof data.config !== 'object' ||
            data.config === null
          )
            throw new Error('Invalid project configuration');
          const enabled: unknown = (data.config as Record<string, unknown>)[feature];
          if (project !== 'default' && enabled !== 'true' && enabled !== '1')
            throw new Error(`${feature} is disabled or unavailable; LXD would use default`);
        }
        const separator = collection.path.includes('?') ? '&' : '?';
        const response = await exec({
          command: 'lxc',
          args: ['query', `${collection.path}${separator}recursion=1`],
        });
        if (response.exitCode !== 0) throw new Error(response.stderr || 'Resource listing failed');
        const listed: unknown = JSON.parse(response.stdout);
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
          const created = await exec({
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
          });
          if (created.exitCode !== 0) throw new Error(created.stderr || 'Resource creation failed');
          if (
            collection.kind === 'projects' &&
            !['false', '0', 'no', 'off'].includes(
              item.config['features.profiles']?.toLowerCase() ?? 'true',
            )
          )
            alsoCreated = [{ kind: 'profile', name: 'default' }];
        }
        const parts = collection.path.split('?');
        const readPath = `${parts[0] ?? ''}/${encodeURIComponent(item.name)}${parts[1] ? `?${parts[1]}` : ''}`;
        const read = await exec({ command: 'lxc', args: ['query', readPath] });
        if (read.exitCode !== 0) throw new Error(read.stderr || 'Resource read-back failed');
        const observed: unknown = JSON.parse(read.stdout);
        if (typeof observed !== 'object' || observed === null || Array.isArray(observed))
          throw new Error('Invalid resource read-back');
        const state = observed as Record<string, unknown>;
        const extra = alsoCreated ? { alsoCreated } : {};
        if (collection.kind === 'networks' && state.managed !== true) {
          results.push({ ...identity, ...extra, status: 'conflict', differingKeys: ['managed'] });
          continue;
        }
        if (
          (collection.kind === 'networks' || collection.kind === 'storagePools') &&
          state.status !== 'Created'
        )
          throw new Error(`Resource not ready: ${String(state.status)}`);
        const differingKeys = differences(item, observed);
        results.push(
          differingKeys.length
            ? { ...identity, ...extra, status: 'conflict', differingKeys }
            : { ...identity, ...extra, status: isNew ? 'created' : 'present' },
        );
      } catch (error) {
        results.push({
          ...identity,
          ...(alsoCreated ? { alsoCreated } : {}),
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return results;
}
