/** Validation of the persisted admission and command settings for a bare pod. */
import { supportsBareSetting } from './setting.js';

/** State owned by the driver, stored outside the caller's workspace. */
export interface BareState {
  /** Admission for new commands; this does not describe existing processes. */
  readonly status: 'running' | 'stopped';
  /** Caller-supplied metadata. */
  readonly metadata: Readonly<Record<string, string>>;
  /** Absolute nice value required for later commands, when configured. */
  readonly nice?: number;
  /** Whether later commands require their internal Darwin background mark set or cleared. */
  readonly background?: boolean;
}

/** Parse state conservatively so malformed data cannot admit commands. */
export function parseBareState(input: string, platform: 'macos' | 'linux'): BareState {
  const value: unknown = JSON.parse(input);
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError('Invalid bare state');
  const data = value as Record<string, unknown>;
  if (
    (data.status !== 'running' && data.status !== 'stopped') ||
    typeof data.metadata !== 'object' ||
    data.metadata === null ||
    Array.isArray(data.metadata) ||
    Object.values(data.metadata).some((entry) => typeof entry !== 'string') ||
    (data.nice !== undefined && !supportsBareSetting(platform, 'nice', data.nice)) ||
    (data.background !== undefined &&
      !supportsBareSetting(platform, 'background', data.background)) ||
    Object.keys(data).some((key) => !['status', 'metadata', 'nice', 'background'].includes(key))
  )
    throw new TypeError('Invalid bare state');
  return data as unknown as BareState;
}
