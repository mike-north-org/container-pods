/** Read local snap LXD API observations without consulting client remote configuration. */
import type { Exec } from '../exec.js';

/** Read a local API resource, rejecting malformed envelopes and failed transport. */
export async function readBootstrapApi(
  exec: Exec,
  path: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const [pathname, query, ...extra] = path.split('?');
  if (
    extra.length ||
    pathname === undefined ||
    !/^\/1\.0(?:\/[A-Za-z0-9_.%~-]+)*$/.test(pathname) ||
    (query !== undefined && !/^[A-Za-z0-9_.%~=&-]*$/.test(query))
  )
    throw new TypeError('Invalid local API path');
  try {
    if (
      pathname.split('/').some((segment) => {
        const decoded = decodeURIComponent(segment);
        return (
          decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')
        );
      })
    )
      throw new TypeError('Invalid local API path');
  } catch {
    throw new TypeError('Invalid local API path');
  }
  const result = await exec({
    command: 'curl',
    args: [
      '--disable',
      '--silent',
      '--show-error',
      '--fail',
      '--noproxy',
      '*',
      '--max-time',
      '60',
      '--unix-socket',
      '/var/snap/lxd/common/lxd/unix.socket',
      `http://.${path}`,
    ],
    signal,
  });
  if (result.exitCode !== 0 || result.signal !== null) throw new Error('Local API read failed');
  let envelope: unknown;
  try {
    envelope = JSON.parse(result.stdout);
  } catch {
    throw new Error('Invalid local API response');
  }
  if (
    typeof envelope !== 'object' ||
    envelope === null ||
    Array.isArray(envelope) ||
    !('type' in envelope) ||
    envelope.type !== 'sync' ||
    !('status_code' in envelope) ||
    envelope.status_code !== 200 ||
    !Object.hasOwn(envelope, 'metadata')
  )
    throw new Error('Invalid local API response');
  return (envelope as Record<string, unknown>).metadata;
}
