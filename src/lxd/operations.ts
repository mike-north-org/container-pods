/** Interpret LXD operation resources without confusing sibling names. */

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Invalid LXD operation object');
  }
  return value as Record<string, unknown>;
}

/** Return whether an unfinished operation refers to the exact instance. */
export function hasPendingOperation(output: string, name: string, project: string): boolean {
  const operations: unknown = JSON.parse(output);
  if (!Array.isArray(operations)) throw new Error('Invalid LXD operation list');
  const matches = (url: unknown): boolean => {
    if (typeof url !== 'string') throw new Error('Invalid LXD resource URL');
    if (!url.startsWith('/') || url.startsWith('//')) throw new Error('Invalid LXD resource URL');
    const rawPath = /^(?:https?:\/\/[^/?#]+)?(\/[^?#]*)/i.exec(url)?.[1];
    if (!rawPath) throw new Error('Invalid LXD resource URL');
    const segments = rawPath.split('/').slice(1).map(decodeURIComponent);
    if (
      segments.some(
        (part) => part === '.' || part === '..' || part.includes('/') || /[\\\0]/.test(part),
      )
    ) {
      throw new Error('Ambiguous LXD resource URL');
    }
    const parsed = new URL(url, 'http://localhost');
    if (!['http:', 'https:'].includes(parsed.protocol) || url.startsWith('//'))
      throw new Error('Invalid LXD resource URL');
    const projects = parsed.searchParams.getAll('project');
    if (projects.length > 1 || projects[0] === '') throw new Error('Invalid LXD project URL');
    if ((projects[0] ?? 'default') !== project) return false;
    if (
      segments[0] !== '1.0' ||
      !['instances', 'containers'].includes(segments[1] ?? '') ||
      segments[2] !== name
    )
      return false;
    return (
      segments.length === 3 ||
      (segments.length === 5 &&
        ['backups', 'snapshots'].includes(segments[3] ?? '') &&
        !!segments[4])
    );
  };
  let pending = false;
  for (const value of operations as unknown[]) {
    const operation = object(value);
    const code = operation['status_code'];
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 100) {
      throw new Error('Invalid LXD operation status');
    }
    const metadata = operation['metadata'] == null ? {} : object(operation['metadata']);
    for (const key of ['entity_url', 'original_entity_url']) {
      if (metadata[key] !== undefined) {
        const matched = matches(metadata[key]);
        if (matched && code < 200) pending = true;
      }
    }
    if (operation['resources'] != null) {
      for (const urls of Object.values(object(operation['resources']))) {
        if (!Array.isArray(urls)) throw new Error('Invalid LXD resource URLs');
        for (const url of urls as unknown[]) {
          const matched = matches(url);
          if (matched && code < 200) pending = true;
        }
      }
    }
  }
  return pending;
}
