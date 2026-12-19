/** Verify a fresh session's effective identity and local LXD socket access. */
import type { Exec } from '../exec.js';
import type { BootstrapOutcome, BootstrapReason } from './bootstrap-outcome.js';

/** Identity established by privileged account and group lookups on the same host. */
export interface AccessIdentity {
  readonly account: string;
  readonly group: string;
  readonly uid: string;
  readonly gid: string;
  readonly daemonVersion: string;
  readonly daemonFingerprint: string;
  readonly daemonPid: number;
  readonly signal?: AbortSignal;
}

/** Verify credentials and a trusted response without following configured LXD remotes. */
export async function verifyBootstrapAccess(
  exec: Exec,
  identity: AccessIdentity,
): Promise<BootstrapOutcome> {
  const failed = (reason: BootstrapReason): BootstrapOutcome => ({
    step: 'verify-access',
    status: 'failed',
    reason,
    mayHaveChanged: false,
  });
  try {
    if (identity.signal?.aborted) return failed('aborted');
    const uid = await exec({ command: 'id', args: ['-u'], signal: identity.signal });
    if (uid.exitCode !== 0 || uid.signal !== null || !/^\d+\s*$/.test(uid.stdout))
      return failed('read-failed');
    if (uid.stdout.trim() !== identity.uid) return failed('wrong-account');
    if (identity.signal?.aborted) return failed('aborted');
    const groups = await exec({ command: 'id', args: ['-G'], signal: identity.signal });
    if (
      groups.exitCode !== 0 ||
      groups.signal !== null ||
      !/^\s*\d+(?:\s+\d+)*\s*$/.test(groups.stdout)
    )
      return failed('read-failed');
    if (!groups.stdout.trim().split(/\s+/).includes(identity.gid)) return failed('stale-session');
    if (identity.signal?.aborted) return failed('aborted');
    const response = await exec({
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
        'http://./1.0',
      ],
      signal: identity.signal,
    });
    if (identity.signal?.aborted) return failed('aborted');
    if (response.exitCode !== 0 || response.signal !== null) return failed('read-failed');
    const parsed: unknown = JSON.parse(response.stdout);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('metadata' in parsed) ||
      typeof parsed.metadata !== 'object' ||
      parsed.metadata === null ||
      !('auth' in parsed.metadata)
    )
      return failed('read-failed');
    if (parsed.metadata.auth !== 'trusted') return failed('permission-denied');
    if (
      !('environment' in parsed.metadata) ||
      typeof parsed.metadata.environment !== 'object' ||
      parsed.metadata.environment === null ||
      !('server_version' in parsed.metadata.environment) ||
      parsed.metadata.environment.server_version !== identity.daemonVersion ||
      !('certificate_fingerprint' in parsed.metadata.environment) ||
      parsed.metadata.environment.certificate_fingerprint !== identity.daemonFingerprint ||
      !('server_pid' in parsed.metadata.environment) ||
      parsed.metadata.environment.server_pid !== identity.daemonPid
    )
      return failed('read-failed');
    return {
      step: 'verify-access',
      status: 'already-satisfied',
      evidence: { kind: 'access', account: identity.account, group: identity.group },
    };
  } catch {
    return failed(identity.signal?.aborted ? 'aborted' : 'read-failed');
  }
}
