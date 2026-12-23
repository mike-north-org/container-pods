/** Compare a complete daemon observation with a trusted version-specific baseline. */
import { pristine521, pristine610 } from './bootstrap-fixtures.js';
import type { BootstrapPristineDifference } from './bootstrap-outcome.js';

/** Describe mismatches without placing host-specific values in the report. Paths use JSON Pointer escaping. */
export function pristineDifferences(
  observation: unknown,
  baseline: unknown,
): BootstrapPristineDifference[] {
  const differences: BootstrapPristineDifference[] = [];
  const captured = baseline === pristine521 || baseline === pristine610;
  const shape = (value: unknown, present: boolean): string =>
    !present ? 'missing' : value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const visit = (
    actual: unknown,
    expected: unknown,
    parts: string[],
    actualPresent = true,
    expectedPresent = true,
  ): void => {
    const path = parts.join('.');
    if (actualPresent && expectedPresent && equal(actual, expected, path, captured)) return;
    if (
      actualPresent &&
      expectedPresent &&
      actual !== null &&
      expected !== null &&
      typeof actual === 'object' &&
      typeof expected === 'object' &&
      Array.isArray(actual) === Array.isArray(expected)
    ) {
      const a = actual as Record<string, unknown>;
      const b = expected as Record<string, unknown>;
      for (const key of new Set([...Object.keys(b), ...Object.keys(a)]))
        visit(a[key], b[key], [...parts, key], Object.hasOwn(a, key), Object.hasOwn(b, key));
      return;
    }
    differences.push({
      path: `/${parts.map((part) => part.replace(/~/g, '~0').replace(/\//g, '~1')).join('/')}`,
      observed: shape(actual, actualPresent),
      expected: shape(expected, expectedPresent),
    });
  };
  visit(observation, baseline, []);
  return differences;
}

/** Writable configuration values must be present as string maps. */
function stringMap(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((entry: unknown) => typeof entry === 'string')
  );
}

/** Startup tasks have no stable enumeration order and can still be running once the API is ready.
 * Require every captured task exactly once, with its full resource-free shape.
 */
function matchesStartupOperations(left: unknown, right: unknown): boolean {
  if (typeof left !== 'object' || left === null || Array.isArray(left)) return false;
  const buckets = left as Record<string, unknown>;
  const expected = (right as typeof pristine521.operations).success;
  const remaining = new Set(expected);
  for (const [status, entries] of Object.entries(buckets)) {
    if ((status !== 'success' && status !== 'running') || !Array.isArray(entries)) return false;
    for (const operation of entries as unknown[]) {
      const match = [...remaining].find((task) =>
        equal(
          operation,
          status === 'running' ? { ...task, status: 'Running', status_code: 103 } : task,
          'operations.success.0',
          true,
        ),
      );
      if (!match) return false;
      remaining.delete(match);
    }
  }
  return remaining.size === 0;
}

/** JSON structural equality preserves absence and distinguishes every array entry. */
function equal(left: unknown, right: unknown, path = '', captured = false): boolean {
  if (captured && path === 'operations') return matchesStartupOperations(left, right);
  if (
    captured &&
    (path === 'version' ||
      path === 'config.volatile.uuid' ||
      /^(operations\.success\.\d+)\.(id|created_at|updated_at)$/.test(path))
  ) {
    if (typeof left !== 'string' || typeof right !== 'string') return false;
    if (path === 'version')
      return (
        /^\d+\.\d+\.\d+$/.test(left) &&
        left.split('.').slice(0, 2).join('.') === right.split('.').slice(0, 2).join('.')
      );
    if (path.endsWith('id') || path.endsWith('uuid'))
      return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(left);
    return (
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(left) && !Number.isNaN(Date.parse(left))
    );
  }
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object')
    return left === right;
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => equal(item, right[index], `${path}.${String(index)}`, captured))
    );
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) =>
        Object.hasOwn(b, key) && equal(a[key], b[key], path ? `${path}.${key}` : key, captured),
    )
  );
}

/** Exact equality is evidence only against a separately established, complete baseline. */
export function isPristineObservation(observation: unknown, baseline: unknown): boolean {
  const captured = baseline === pristine521 || baseline === pristine610;
  if (typeof baseline !== 'object' || baseline === null || Array.isArray(baseline)) return false;
  const expected = baseline as Record<string, unknown>;
  const keys = [
    'version',
    'clustered',
    'config',
    'projects',
    'profiles',
    'storagePools',
    'networks',
    'networkAcls',
    'networkZones',
    'instances',
    'images',
    'imageAliases',
    'certificates',
    'authGroups',
    'identities',
    'identityProviderGroups',
    'operations',
  ];
  if (
    Object.keys(expected).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(expected, key))
  )
    return false;
  if (
    typeof expected.version !== 'string' ||
    !expected.version ||
    expected.clustered !== false ||
    !stringMap(expected.config)
  )
    return false;
  for (const key of [
    'storagePools',
    'networks',
    'networkAcls',
    'networkZones',
    'instances',
    'images',
    'imageAliases',
    'certificates',
    'identities',
    'identityProviderGroups',
  ]) {
    if (!Array.isArray(expected[key]) || expected[key].length !== 0) return false;
  }
  if (
    !Array.isArray(expected.authGroups) ||
    expected.authGroups.length !== 1 ||
    typeof expected.authGroups[0] !== 'object' ||
    expected.authGroups[0] === null ||
    (expected.authGroups[0] as Record<string, unknown>).name !== 'admins'
  )
    return false;
  const admin = expected.authGroups[0] as Record<string, unknown>;
  if (
    admin.description !== 'Server administrators' ||
    !equal(admin.permissions, [{ entity_type: 'server', entitlement: 'admin', url: '/1.0' }]) ||
    typeof admin.identities !== 'object' ||
    admin.identities === null ||
    Array.isArray(admin.identities) ||
    Object.keys(admin.identities).length !== 0 ||
    !(
      admin.identity_provider_groups === null ||
      (Array.isArray(admin.identity_provider_groups) && admin.identity_provider_groups.length === 0)
    )
  )
    return false;
  if (
    typeof expected.operations !== 'object' ||
    expected.operations === null ||
    Array.isArray(expected.operations) ||
    (!captured &&
      Object.values(expected.operations).some(
        (value: unknown) => !Array.isArray(value) || value.length !== 0,
      ))
  )
    return false;
  for (const key of ['projects', 'profiles']) {
    const entries: unknown = expected[key];
    if (
      !Array.isArray(entries) ||
      entries.length !== 1 ||
      typeof entries[0] !== 'object' ||
      entries[0] === null ||
      (entries[0] as Record<string, unknown>).name !== 'default'
    )
      return false;
    const entry = entries[0] as Record<string, unknown>;
    if (!stringMap(entry.config)) return false;
    if (key === 'profiles') {
      const devices = entry.devices;
      if (
        typeof devices !== 'object' ||
        devices === null ||
        Array.isArray(devices) ||
        !Object.values(devices).every(stringMap)
      )
        return false;
    }
  }
  return equal(observation, baseline, '', captured);
}
