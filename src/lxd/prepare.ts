/** Create explicitly requested node resources without changing existing resources. */
import type { Exec } from '../exec.js';
import { isParsedNodeProfile, type ParsedNodeProfile } from '../node-profile.js';

/** Outcome of preparing one resource. */
export type PrepareOutcome =
  | { readonly kind: string; readonly name: string; readonly status: 'created' | 'present' }
  | {
      readonly kind: string;
      readonly name: string;
      readonly status: 'conflict';
      readonly differingKeys: readonly string[];
    }
  | {
      readonly kind: string;
      readonly name: string;
      readonly status: 'failed';
      readonly error: string;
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

/** Prepare each item independently; callers serialize concurrent resource changes. */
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
  ];
  for (const collection of collections) {
    for (const item of collection.items) {
      const identity = { kind: collection.kind, name: item.name };
      try {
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
        if (matches.length === 1) {
          const differingKeys = differences(item, matches[0]);
          results.push(
            differingKeys.length
              ? { ...identity, status: 'conflict', differingKeys }
              : { ...identity, status: 'present' },
          );
          continue;
        }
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
        results.push({ ...identity, status: 'created' });
      } catch (error) {
        results.push({
          ...identity,
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return results;
}
