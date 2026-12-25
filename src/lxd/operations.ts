/** Interpret LXD operation resources without confusing sibling names. */

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Invalid LXD operation object');
  }
  return value as Record<string, unknown>;
}

/** Caller-confirmed origin for absolute operation resource identifiers. @public */
export interface LxdPendingOperationOptions {
  /** Absolute HTTP(S) origin whose identifiers may be inspected, never fetched. */
  readonly resourceOrigin?: string;
}

/** An operation observation could not establish whether the instance is affected. @public */
export class LxdOperationObservationError extends Error {
  /** Preserve the reason operation evidence was inconclusive. */
  constructor(
    /** Reason the observation could not establish the operation's scope. */
    readonly reason: 'invalid-response' | 'invalid-resource' | 'untrusted-origin' | 'read-failed',
  ) {
    super(`LXD operation observation: ${reason}`);
    this.name = 'LxdOperationObservationError';
  }
}

/** Return whether an unfinished operation refers to the exact instance. */
export function hasPendingOperation(
  output: string,
  name: string,
  project: string,
  options?: LxdPendingOperationOptions,
): { pending: boolean; skipped: number } {
  let operations: unknown;
  try {
    operations = JSON.parse(output);
  } catch {
    throw new LxdOperationObservationError('invalid-response');
  }
  if (!Array.isArray(operations)) throw new LxdOperationObservationError('invalid-response');
  let origin: string | undefined;
  if (options?.resourceOrigin !== undefined) {
    try {
      const parsed = new URL(options.resourceOrigin);
      if (
        /[\\\s\p{Cc}]/u.test(options.resourceOrigin) ||
        !['http:', 'https:'].includes(parsed.protocol) ||
        !/^https?:\/\/[^/?#@]+\/?$/i.test(options.resourceOrigin) ||
        parsed.username ||
        parsed.password ||
        parsed.pathname !== '/' ||
        parsed.search ||
        parsed.hash
      )
        throw new Error();
      origin = parsed.origin;
    } catch {
      throw new LxdOperationObservationError('untrusted-origin');
    }
  }
  const matches = (url: unknown): boolean => {
    if (
      typeof url !== 'string' ||
      /[#\\\s]/u.test(url) ||
      /\p{Cc}/u.test(url) ||
      /%(?![\da-f]{2})/i.test(url)
    )
      throw new LxdOperationObservationError('invalid-resource');
    if (url.startsWith('//') || (!url.startsWith('/') && !/^https?:\/\//i.test(url)))
      throw new LxdOperationObservationError('invalid-resource');
    if (/^https?:\/\/[^/?#]*@/i.test(url))
      throw new LxdOperationObservationError('invalid-resource');
    const rawPath = /^(?:https?:\/\/[^/?#]+)?(\/[^?#]*)/i.exec(url)?.[1];
    if (!rawPath) throw new LxdOperationObservationError('invalid-resource');
    let segments: string[];
    try {
      segments = rawPath.split('/').slice(1).map(decodeURIComponent);
    } catch {
      throw new LxdOperationObservationError('invalid-resource');
    }
    if (
      segments.some(
        (part) => part === '.' || part === '..' || part.includes('/') || /[\\\0]/.test(part),
      )
    ) {
      throw new LxdOperationObservationError('invalid-resource');
    }
    let parsed: URL;
    try {
      parsed = new URL(url, 'http://localhost');
    } catch {
      throw new LxdOperationObservationError('invalid-resource');
    }
    if (parsed.username || parsed.password || parsed.hash)
      throw new LxdOperationObservationError('invalid-resource');
    if (!url.startsWith('/') && (!origin || parsed.origin !== origin))
      throw new LxdOperationObservationError('untrusted-origin');
    if (!['http:', 'https:'].includes(parsed.protocol) || url.startsWith('//'))
      throw new LxdOperationObservationError('invalid-resource');
    try {
      decodeURIComponent(parsed.search.replace(/\+/g, ' '));
    } catch {
      throw new LxdOperationObservationError('invalid-resource');
    }
    // Go's query parser rejects raw semicolons rather than treating them as data.
    if (parsed.search.includes(';')) throw new LxdOperationObservationError('invalid-resource');
    const projects = parsed.searchParams.getAll('project');
    if (projects.length > 1 || projects[0] === '')
      throw new LxdOperationObservationError('invalid-resource');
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
  let skipped = 0;
  for (const value of operations as unknown[]) {
    try {
      const operation = object(value);
      const code = operation['status_code'];
      if (code !== null && (typeof code !== 'number' || !Number.isInteger(code) || code < 100)) {
        throw new LxdOperationObservationError('invalid-response');
      }
      if (code !== null && code >= 200) continue;
      let rowPending = false;
      const metadata = operation['metadata'] == null ? {} : object(operation['metadata']);
      for (const key of ['entity_url', 'original_entity_url']) {
        if (metadata[key] !== undefined) {
          const matched = matches(metadata[key]);
          if (matched) rowPending = true;
        }
      }
      if (operation['resources'] != null) {
        for (const urls of Object.values(object(operation['resources']))) {
          if (!Array.isArray(urls)) throw new Error('Invalid LXD resource URLs');
          for (const url of urls as unknown[]) {
            const matched = matches(url);
            if (matched) rowPending = true;
          }
        }
      }
      pending ||= rowPending;
    } catch {
      skipped++;
    }
  }
  return { pending, skipped };
}
