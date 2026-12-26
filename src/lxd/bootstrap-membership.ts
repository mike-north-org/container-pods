/** Append a local account to the daemon socket group with read-back. */
import type { Exec, ExecRequest } from '../exec.js';
import { BootstrapDeadlineBeforeDispatch } from './bootstrap-deadline.js';
import type { BootstrapOutcome, BootstrapReason } from './bootstrap-outcome.js';

/** Identity verified from local records for subsequent session checking. */
export interface MembershipIdentity {
  readonly account: string;
  readonly group: string;
  readonly uid: string;
  readonly gid: string;
}

/** Verify socket ownership and append only the explicitly selected local membership. */
export async function ensureBootstrapMembership(
  exec: Exec,
  membership: { readonly account: string; readonly group: string },
  signal?: AbortSignal,
): Promise<{ readonly outcome: BootstrapOutcome; readonly identity?: MembershipIdentity }> {
  let writing = false;
  let acknowledged = false;
  const failed = (
    reason: BootstrapReason,
    changed: boolean,
    conflict = false,
  ): { outcome: BootstrapOutcome } => ({
    outcome: {
      step: 'membership',
      status: conflict ? 'conflict' : changed ? 'unverified' : 'failed',
      reason,
      mayHaveChanged: changed,
    },
  });
  const read = async (request: ExecRequest): Promise<string> => {
    const result = await exec({ ...request, signal });
    if (result.exitCode !== 0 || result.signal !== null) throw new Error('read failed');
    return result.stdout.trim();
  };
  try {
    const passwd = (
      await read({ command: 'getent', args: ['-s', 'files', 'passwd', membership.account] })
    ).split(':');
    const group = (
      await read({ command: 'getent', args: ['-s', 'files', 'group', membership.group] })
    ).split(':');
    if (
      passwd.length !== 7 ||
      passwd[0] !== membership.account ||
      !/^\d+$/.test(passwd[2] ?? '') ||
      group.length !== 4 ||
      group[0] !== membership.group ||
      !/^\d+$/.test(group[2] ?? '')
    )
      return failed('read-failed', false);
    const uid = passwd[2] ?? '';
    const gid = group[2] ?? '';
    const resolvedAccount = (
      await read({ command: 'getent', args: ['passwd', membership.account] })
    ).split(':');
    if (
      resolvedAccount.length !== 7 ||
      resolvedAccount[0] !== membership.account ||
      resolvedAccount[2] !== uid ||
      resolvedAccount[3] !== passwd[3]
    )
      return failed('wrong-account', false, true);
    const resolvedGroup = (
      await read({ command: 'getent', args: ['group', membership.group] })
    ).split(':');
    if (
      resolvedGroup.length !== 4 ||
      resolvedGroup[0] !== membership.group ||
      resolvedGroup[2] !== gid
    )
      return failed('wrong-group', false, true);
    const socketStat = await read({
      command: 'stat',
      args: ['-c', '%f:%g', '/var/snap/lxd/common/lxd/unix.socket'],
    });
    const match = /^([0-9a-f]+):(\d+)$/.exec(socketStat);
    if (!match || (Number.parseInt(match[1] ?? '', 16) & 0xf000) !== 0xc000)
      return failed('read-failed', false);
    const socketGid = match[2];
    if (socketGid !== gid) return failed('wrong-group', false, true);
    const groups = async (): Promise<string[]> => {
      const value = await read({ command: 'id', args: ['-G', '--', membership.account] });
      if (!/^\d+(?:\s+\d+)*$/.test(value)) throw new Error('invalid groups');
      return value.split(/\s+/);
    };
    const exists = (await groups()).includes(gid);
    if (!exists) {
      if (signal?.aborted) return failed('aborted', false);
      writing = true;
      const result = await exec({
        command: 'usermod',
        args: ['-a', '-G', membership.group, '--', membership.account],
        signal,
      });
      if (result.exitCode !== 0 || result.signal !== null)
        return failed(signal?.aborted ? 'aborted' : 'write-failed', true);
      acknowledged = true;
      if (!(await groups()).includes(gid)) return failed('readback-mismatch', true);
    }
    return {
      outcome: {
        step: 'membership',
        status: exists ? 'already-satisfied' : 'changed',
        evidence: { kind: 'membership', ...membership },
      },
      identity: { ...membership, uid, gid },
    };
  } catch (error) {
    if (error instanceof BootstrapDeadlineBeforeDispatch && !acknowledged) writing = false;
    return failed(signal?.aborted ? 'aborted' : writing ? 'write-failed' : 'read-failed', writing);
  }
}
