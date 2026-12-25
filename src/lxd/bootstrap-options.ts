/** Inputs and validation for privileged, caller-controlled local LXD initialization. */
import type { Exec } from '../exec.js';
import { parseBootstrapPreseed, type BootstrapPreseed } from './bootstrap-preseed.js';

/** Explicit host authority and initialization choices; the caller excludes other writers. @public */
export interface LxdBootstrapOptions {
  /** Executes on the target host with root authority. */
  readonly rootExec: Exec;
  /** Whether to require snapd or permit installing it with apt. */
  readonly snapd:
    | {
        /** Refuse when snapd is absent. */
        readonly kind: 'require-present';
      }
    | {
        /** Permit installation through apt. */
        readonly kind: 'apt';
        /** Whether apt refreshes its package index before installation. */
        readonly updatePackageIndex: boolean;
      };
  /** Snap tracking channel, selected by the caller. */
  readonly channel: string;
  /** Single-member configuration, supplied as YAML. */
  readonly preseed: string | Uint8Array;
  /** Assertion that other administrators and daemon writers are excluded. */
  readonly exclusiveInitialization: true;
  /** Bound passed to the daemon readiness command. */
  readonly readyTimeoutSeconds: number;
  /** Caller-controlled cancellation of host operations. */
  readonly signal?: AbortSignal;
  /** Existing local account and the daemon's socket-access group. */
  readonly membership?: {
    /** Existing account to grant socket access. */
    readonly account: string;
    /** Existing group governing daemon socket access. */
    readonly group: string;
  };
  /** Executor from a fresh login as the requested account. */
  readonly accessExec?: Exec;
}

/** Detached configuration and the executor capabilities for one run. */
export type ValidatedBootstrapOptions = Omit<LxdBootstrapOptions, 'preseed'> & {
  readonly preseed: BootstrapPreseed;
};

/** Refuse invalid inputs before any command can mutate the target host. */
export function validateBootstrapOptions(options: LxdBootstrapOptions): ValidatedBootstrapOptions {
  const exclusive: unknown = options.exclusiveInitialization;
  const snapd: unknown = options.snapd;
  if (typeof options.rootExec !== 'function' || exclusive !== true)
    throw new TypeError('Root executor and exclusive initialization are required');
  if (
    typeof snapd !== 'object' ||
    snapd === null ||
    !('kind' in snapd) ||
    (snapd.kind !== 'require-present' && snapd.kind !== 'apt')
  )
    throw new TypeError('Invalid snapd choice');
  if (options.snapd.kind === 'apt' && typeof options.snapd.updatePackageIndex !== 'boolean')
    throw new TypeError('Invalid apt choice');
  if (typeof options.channel !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.+/-]*$/.test(options.channel))
    throw new TypeError('Invalid channel');
  if (!Number.isSafeInteger(options.readyTimeoutSeconds) || options.readyTimeoutSeconds <= 0)
    throw new TypeError('Invalid readiness timeout');
  if (options.membership !== undefined) {
    const validName = (name: string): boolean =>
      typeof name === 'string' && /^[a-z_][a-z0-9_.-]*\$?$/i.test(name);
    if (!validName(options.membership.account) || !validName(options.membership.group))
      throw new TypeError('Invalid account or group');
  }
  if (
    options.accessExec !== undefined &&
    (typeof options.accessExec !== 'function' || options.membership === undefined)
  )
    throw new TypeError('Access verification requires membership');
  const preseed = parseBootstrapPreseed(options.preseed);
  return {
    ...options,
    snapd: { ...options.snapd },
    ...(options.membership ? { membership: { ...options.membership } } : {}),
    preseed,
  };
}
