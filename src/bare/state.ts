/** Validation of the persisted admission and command settings for a bare pod. */
import { supportsBareSetting } from './setting.js';
import { parseProviderJson } from '../mutation-error.js';

/** State owned by the driver, stored outside the caller's workspace. */
export interface BareState {
  /** Identity assigned at creation; absent for legacy state. */
  readonly instanceId?: string;
  /** Incarnation that originally received the initial metadata. */
  readonly creationInstanceId?: string;
  /** Admission for new commands; this does not describe existing processes. */
  readonly status: 'running' | 'stopped';
  /** Caller-supplied metadata. */
  readonly metadata: Readonly<Record<string, string>>;
  /** Absolute nice value required for later commands, when configured. */
  readonly nice?: number;
  /** Whether later commands require their internal Darwin background mark set or cleared. */
  readonly background?: boolean;
  /** Identities recorded at guest admission, retained to detect PID reuse. */
  readonly processes?: readonly {
    readonly pid: number;
    readonly pgid: number;
    readonly start: string;
  }[];
}

/** Parse state conservatively so malformed data cannot admit commands. */
export function parseBareState(input: string, platform: 'macos' | 'linux'): BareState {
  const value = parseProviderJson(input);
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError('Invalid bare state');
  const data = value as Record<string, unknown>;
  if (
    (data.status !== 'running' && data.status !== 'stopped') ||
    typeof data.metadata !== 'object' ||
    data.metadata === null ||
    Array.isArray(data.metadata) ||
    (data.instanceId !== undefined && (typeof data.instanceId !== 'string' || !data.instanceId)) ||
    (data.creationInstanceId !== undefined &&
      (typeof data.creationInstanceId !== 'string' || !data.creationInstanceId)) ||
    Object.values(data.metadata).some((entry) => typeof entry !== 'string') ||
    (data.nice !== undefined && !supportsBareSetting(platform, 'nice', data.nice)) ||
    (data.background !== undefined &&
      !supportsBareSetting(platform, 'background', data.background)) ||
    (data.processes !== undefined &&
      (!Array.isArray(data.processes) ||
        data.processes.some((entry: unknown) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
          const record = entry as Record<string, unknown>;
          return (
            Object.keys(record).sort().join(',') !== 'pgid,pid,start' ||
            !Number.isSafeInteger(record.pid) ||
            (record.pid as number) <= 0 ||
            !Number.isSafeInteger(record.pgid) ||
            (record.pgid as number) <= 0 ||
            typeof record.start !== 'string' ||
            record.start.length === 0
          );
        }))) ||
    Object.keys(data).some(
      (key) =>
        ![
          'status',
          'metadata',
          'nice',
          'background',
          'instanceId',
          'creationInstanceId',
          'processes',
        ].includes(key),
    )
  )
    throw new TypeError('Invalid bare state');
  return data as unknown as BareState;
}
