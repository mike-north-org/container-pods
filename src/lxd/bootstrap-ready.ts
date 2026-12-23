/** Wait for the snap daemon and validate its local server identity. */
import type { Exec } from '../exec.js';
import { readBootstrapApi } from './bootstrap-api.js';
import type { BootstrapOutcome, BootstrapReason } from './bootstrap-outcome.js';

/** waitready reports the elapsed deadline as a duration followed by "timeout". */
const waitreadyTimeout = /\btimed? out\b|\bLXD daemon not reachable after \S+ timeout\b/i;

/** Readiness is a point-in-time observation, not a guarantee of later availability. */
export async function ensureBootstrapReady(
  exec: Exec,
  timeoutSeconds: number,
  signal?: AbortSignal,
): Promise<BootstrapOutcome> {
  const failed = (reason: BootstrapReason): BootstrapOutcome => ({
    step: 'ready',
    status: 'failed',
    reason,
    mayHaveChanged: false,
  });
  try {
    if (signal?.aborted) return failed('aborted');
    const ready = await exec({
      command: 'env',
      args: [
        '-u',
        'LXD_DIR',
        '-u',
        'LXD_SOCKET',
        '-u',
        'LXD_CONF',
        '/snap/bin/lxd',
        'waitready',
        `--timeout=${String(timeoutSeconds)}`,
      ],
      signal,
    });
    if (signal?.aborted) return failed('aborted');
    if (ready.exitCode !== 0 || ready.signal !== null)
      return failed(waitreadyTimeout.test(ready.stderr) ? 'timed-out' : 'read-failed');
    const metadata = await readBootstrapApi(exec, '/1.0', signal);
    if (
      typeof metadata !== 'object' ||
      metadata === null ||
      !('auth' in metadata) ||
      metadata.auth !== 'trusted' ||
      !('environment' in metadata) ||
      typeof metadata.environment !== 'object' ||
      metadata.environment === null ||
      !('server_version' in metadata.environment) ||
      typeof metadata.environment.server_version !== 'string' ||
      !('server_clustered' in metadata.environment)
    )
      return failed('read-failed');
    const server = metadata.environment;
    const version = server.server_version as string;
    const match = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(version);
    if (
      !match ||
      server.server_clustered !== false ||
      (Number(match[1]) < 6 && !(Number(match[1]) === 5 && Number(match[2]) >= 21))
    )
      return failed('unsupported-daemon');
    return { step: 'ready', status: 'already-satisfied', evidence: { kind: 'daemon', version } };
  } catch {
    return failed(signal?.aborted ? 'aborted' : 'read-failed');
  }
}
