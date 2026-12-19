/** Compare a complete daemon observation with a trusted version-specific baseline. */

/** Writable configuration values must be present as string maps. */
function stringMap(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((entry: unknown) => typeof entry === 'string')
  );
}

/** JSON structural equality preserves absence and distinguishes every array entry. */
function equal(left: unknown, right: unknown): boolean {
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object')
    return left === right;
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => equal(item, right[index]))
    );
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && equal(a[key], b[key]))
  );
}

/** Exact equality is evidence only against a separately established, complete baseline. */
export function isPristineObservation(observation: unknown, baseline: unknown): boolean {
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
    Object.values(expected.operations).some(
      (value: unknown) => !Array.isArray(value) || value.length !== 0,
    )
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
  return equal(observation, baseline);
}
