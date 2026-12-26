/** Serialize validated choices for one privileged host execution. */
import type { Exec } from '../exec.js';
import type { BootstrapHostOptions, BootstrapHostResult } from './bootstrap-host.js';
import {
  validateBootstrapOptions,
  type LxdBootstrapOptions,
  type ValidatedBootstrapOptions,
} from './bootstrap-options.js';

/** Executors and signals stay in their own execution context. */
export function encodeBootstrapHostInput(options: ValidatedBootstrapOptions): string {
  return JSON.stringify({
    snapd: options.snapd,
    channel: options.channel,
    preseed: Buffer.from(options.preseed.bytes).toString('base64'),
    exclusiveInitialization: options.exclusiveInitialization,
    readyTimeoutSeconds: options.readyTimeoutSeconds,
    ...(options.hostTimeoutSeconds === undefined
      ? {}
      : { hostTimeoutSeconds: options.hostTimeoutSeconds }),
    ...(options.membership ? { membership: options.membership } : {}),
    accessRequested: options.accessExec !== undefined,
  });
}

/** Validate the ordered host report before using any of its observations. */
export function decodeBootstrapHostResult(text: string): BootstrapHostResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new TypeError('Invalid bootstrap report');
  }
  if (
    typeof raw !== 'object' ||
    raw === null ||
    Array.isArray(raw) ||
    !('outcomes' in raw) ||
    !Array.isArray(raw.outcomes)
  )
    throw new TypeError('Invalid bootstrap report');
  const record = raw as Record<string, unknown>;
  const only = (data: Record<string, unknown>, allowed: readonly string[]): boolean =>
    Object.keys(data).every((key) => allowed.includes(key));
  if (!only(record, ['outcomes', 'accessIdentity']))
    throw new TypeError('Invalid bootstrap report');
  const outcomes: unknown[] = raw.outcomes as unknown[];
  const steps = ['snapd', 'install', 'ready', 'initialize', 'membership', 'verify-access'];
  const kinds = ['snapd', 'snap', 'daemon', 'initialization', 'membership', 'access'];
  const reasons = [
    'wrong-channel',
    'unsupported-host',
    'unsupported-daemon',
    'existing-state',
    'read-failed',
    'write-failed',
    'readback-mismatch',
    'wrong-account',
    'stale-session',
    'wrong-group',
    'permission-denied',
    'timed-out',
    'aborted',
  ];
  if (outcomes.length !== 6 && !(outcomes.length === 5 && record.accessIdentity !== undefined))
    throw new TypeError('Invalid bootstrap report');
  let stopped = false;
  let membershipSkipped = false;
  for (const [index, item] of outcomes.entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item))
      throw new TypeError('Invalid bootstrap report');
    const row = item as Record<string, unknown>;
    if (row.step !== steps[index]) throw new TypeError('Invalid bootstrap report');
    if (row.status === 'changed' || row.status === 'already-satisfied') {
      if (
        stopped ||
        (index === 5 && membershipSkipped) ||
        !only(row, ['step', 'status', 'evidence']) ||
        typeof row.evidence !== 'object' ||
        row.evidence === null ||
        Array.isArray(row.evidence)
      )
        throw new TypeError('Invalid bootstrap report');
      const evidence = row.evidence as Record<string, unknown>;
      if (evidence.kind !== kinds[index]) throw new TypeError('Invalid bootstrap report');
      const fields =
        index === 0 || index === 2
          ? ['version']
          : index === 1
            ? ['channel', 'revision']
            : index === 4 || index === 5
              ? ['account', 'group']
              : [];
      if (!only(evidence, ['kind', ...fields, ...(index === 3 ? ['verifiedResources'] : [])]))
        throw new TypeError('Invalid bootstrap report');
      if (fields.some((key) => typeof evidence[key] !== 'string' || !evidence[key]))
        throw new TypeError('Invalid bootstrap report');
      if (
        index === 3 &&
        (!Array.isArray(evidence.verifiedResources) ||
          !evidence.verifiedResources.every((entry: unknown) => typeof entry === 'string'))
      )
        throw new TypeError('Invalid bootstrap report');
    } else if (
      row.status === 'failed' ||
      row.status === 'conflict' ||
      row.status === 'unverified'
    ) {
      if (
        stopped ||
        (index === 5 && membershipSkipped) ||
        !only(row, ['step', 'status', 'reason', 'mayHaveChanged', 'evidence']) ||
        typeof row.reason !== 'string' ||
        !reasons.includes(row.reason) ||
        typeof row.mayHaveChanged !== 'boolean'
      )
        throw new TypeError('Invalid bootstrap report');
      if (row.evidence !== undefined) {
        const evidence: unknown = row.evidence;
        if (
          index !== 3 ||
          row.status !== 'conflict' ||
          row.reason !== 'existing-state' ||
          typeof evidence !== 'object' ||
          evidence === null ||
          Array.isArray(evidence) ||
          !only(evidence as Record<string, unknown>, ['kind', 'differences']) ||
          (evidence as Record<string, unknown>).kind !== 'pristine-mismatch' ||
          !Array.isArray((evidence as Record<string, unknown>).differences) ||
          !((evidence as Record<string, unknown>).differences as unknown[]).every(
            (item: unknown) =>
              typeof item === 'object' &&
              item !== null &&
              !Array.isArray(item) &&
              only(item as Record<string, unknown>, ['path', 'observed', 'expected']) &&
              ['path', 'observed', 'expected'].every(
                (key) => typeof (item as Record<string, unknown>)[key] === 'string',
              ),
          )
        )
          throw new TypeError('Invalid bootstrap report');
      }
      stopped = true;
    } else if (row.status === 'skipped') {
      if (!only(row, ['step', 'status', 'reason'])) throw new TypeError('Invalid bootstrap report');
      if (!['blocked', 'not-requested', 'fresh-session-required'].includes(String(row.reason)))
        throw new TypeError('Invalid bootstrap report');
      if (index < 4 && !stopped) throw new TypeError('Invalid bootstrap report');
      if (index === 4) membershipSkipped = true;
    } else throw new TypeError('Invalid bootstrap report');
  }
  if (outcomes.length === 5) {
    const identity: unknown = record.accessIdentity;
    if (
      stopped ||
      membershipSkipped ||
      typeof identity !== 'object' ||
      identity === null ||
      Array.isArray(identity)
    )
      throw new TypeError('Invalid bootstrap report');
    const data = identity as Record<string, unknown>;
    if (
      !only(data, [
        'account',
        'group',
        'uid',
        'gid',
        'daemonVersion',
        'daemonFingerprint',
        'daemonPid',
      ])
    )
      throw new TypeError('Invalid bootstrap report');
    if (
      ['account', 'group', 'uid', 'gid', 'daemonVersion', 'daemonFingerprint'].some(
        (key) => typeof data[key] !== 'string' || !data[key],
      )
    )
      throw new TypeError('Invalid bootstrap report');
    if (
      !Number.isSafeInteger(data.daemonPid) ||
      Number(data.daemonPid) <= 0 ||
      !/^\d+$/.test(String(data.uid)) ||
      !/^\d+$/.test(String(data.gid))
    )
      throw new TypeError('Invalid bootstrap report');
  } else if (record.accessIdentity !== undefined) throw new TypeError('Invalid bootstrap report');
  return raw as BootstrapHostResult;
}

/** Decode and revalidate the detached request before a host command is dispatched. */
export function decodeBootstrapHostInput(text: string): BootstrapHostOptions {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new TypeError('Invalid bootstrap request');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError('Invalid bootstrap request');
  const data = value as Record<string, unknown>;
  if (
    typeof data.preseed !== 'string' ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data.preseed) ||
    typeof data.accessRequested !== 'boolean'
  )
    throw new TypeError('Invalid bootstrap request');
  const bytes = Buffer.from(data.preseed, 'base64');
  if (bytes.toString('base64') !== data.preseed) throw new TypeError('Invalid bootstrap request');
  const unusedExec: Exec = () => {
    throw new Error('Executor is not available');
  };
  const options = validateBootstrapOptions({
    ...data,
    preseed: bytes,
    rootExec: unusedExec,
    ...(data.accessRequested ? { accessExec: unusedExec } : {}),
  } as unknown as LxdBootstrapOptions);
  return {
    snapd: options.snapd,
    channel: options.channel,
    preseed: options.preseed,
    exclusiveInitialization: true,
    readyTimeoutSeconds: options.readyTimeoutSeconds,
    ...(options.hostTimeoutSeconds === undefined
      ? {}
      : { hostTimeoutSeconds: options.hostTimeoutSeconds }),
    ...(options.membership ? { membership: options.membership } : {}),
    accessRequested: data.accessRequested,
  };
}
