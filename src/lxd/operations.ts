/** Interpret LXD operation resources without confusing sibling names. */

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Invalid LXD operation object');
  }
  return value as Record<string, unknown>;
}

/** Return whether an unfinished operation refers to the exact instance. */
export function hasPendingOperation(output: string, name: string): boolean {
  const operations: unknown = JSON.parse(output);
  if (!Array.isArray(operations)) throw new Error('Invalid LXD operation list');
  const matches = (url: unknown): boolean => {
    if (typeof url !== 'string') throw new Error('Invalid LXD resource URL');
    const path = decodeURIComponent(new URL(url, 'http://localhost').pathname);
    return path === `/1.0/instances/${name}` || path === `/1.0/containers/${name}`;
  };
  let pending = false;
  for (const value of operations as unknown[]) {
    const operation = object(value);
    const code = operation['status_code'];
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 100) {
      throw new Error('Invalid LXD operation status');
    }
    if (code >= 200) continue;
    const metadata = operation['metadata'] == null ? {} : object(operation['metadata']);
    for (const key of ['entity_url', 'original_entity_url']) {
      if (metadata[key] !== undefined && matches(metadata[key])) pending = true;
    }
    if (operation['resources'] != null) {
      for (const urls of Object.values(object(operation['resources']))) {
        if (!Array.isArray(urls)) throw new Error('Invalid LXD resource URLs');
        for (const url of urls as unknown[]) if (matches(url)) pending = true;
      }
    }
  }
  return pending;
}
