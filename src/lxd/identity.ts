/** Compare the daemon and authenticated principal reached by two LXD transports. */
import type { Exec } from '../exec.js';
import { parseProviderJson } from '../mutation-error.js';
import { requestLxd } from './http.js';
import type { LxdRemote } from './remote.js';

/** Extract the fields that bind an operation to a daemon and authenticated user. */
function identity(value: unknown, unix: boolean): readonly (string | number)[] {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('environment' in value) ||
    typeof value.environment !== 'object' ||
    value.environment === null ||
    !('certificate_fingerprint' in value.environment) ||
    !('server_name' in value.environment) ||
    !('auth' in value) ||
    !('auth_user_name' in value)
  )
    throw new Error('Invalid LXD identity');
  const fields = [
    value.environment.certificate_fingerprint,
    value.environment.server_name,
    value.auth,
    value.auth_user_name,
  ];
  if (!fields.every((field) => typeof field === 'string')) throw new Error('Invalid LXD identity');
  if (unix) {
    if (
      !('server_pid' in value.environment) ||
      !Number.isSafeInteger(value.environment.server_pid) ||
      Number(value.environment.server_pid) <= 0
    )
      throw new Error('Invalid LXD identity PID');
    return [...fields, Number(value.environment.server_pid)];
  }
  return fields;
}

/** Read capabilities from the HTTP endpoint after matching the authenticated daemon. */
export async function verifyLxdIdentity(
  exec: Exec,
  remote: LxdRemote,
  project: string,
  remoteName?: string,
): Promise<{ readonly supportsCreateStart: boolean }> {
  const path = `/1.0?project=${encodeURIComponent(project)}`;
  const client = await exec({
    command: 'env',
    args: [
      'LXC_ALIASES=1',
      'lxc',
      'query',
      '--',
      remoteName === undefined ? path : `${remoteName}:${path}`,
    ],
    signal: AbortSignal.timeout(60000),
    killSignal: 'SIGKILL',
    killProcessGroup: true,
  });
  if (client.exitCode !== 0) throw new Error('Cannot inspect LXD client identity');
  const server = await requestLxd(exec, remote, path);
  if (server.status !== 200) throw new Error('Cannot inspect LXD HTTP identity');
  const envelope = parseProviderJson(server.body);
  if (typeof envelope !== 'object' || envelope === null || !('metadata' in envelope))
    throw new Error('Invalid LXD identity');
  if (
    JSON.stringify(
      identity(parseProviderJson(client.stdout), remote.curlArgs.includes('--unix-socket')),
    ) !== JSON.stringify(identity(envelope.metadata, remote.curlArgs.includes('--unix-socket')))
  )
    throw new Error('LXD identity mismatch');
  const metadata = envelope.metadata;
  return {
    supportsCreateStart:
      typeof metadata === 'object' &&
      metadata !== null &&
      'api_extensions' in metadata &&
      Array.isArray(metadata.api_extensions) &&
      metadata.api_extensions.includes('instance_create_start'),
  };
}
