/** Read the data needed for requested-state and pristine-state decisions. */
import type { Exec } from '../exec.js';
import { readBootstrapApi } from './bootstrap-api.js';
import { readBootstrapInventory } from './bootstrap-inventory.js';
import type { InitializationObservation } from './bootstrap-initialize.js';

/** Read the same local daemon's root and collections; incomplete reads throw. */
export async function readBootstrapState(
  exec: Exec,
  signal?: AbortSignal,
): Promise<InitializationObservation> {
  const root = await readBootstrapApi(exec, '/1.0', signal);
  if (
    typeof root !== 'object' ||
    root === null ||
    !('auth' in root) ||
    root.auth !== 'trusted' ||
    !('config' in root) ||
    typeof root.config !== 'object' ||
    root.config === null ||
    Array.isArray(root.config) ||
    !('environment' in root) ||
    typeof root.environment !== 'object' ||
    root.environment === null ||
    !('server_version' in root.environment) ||
    typeof root.environment.server_version !== 'string' ||
    !('server_clustered' in root.environment) ||
    typeof root.environment.server_clustered !== 'boolean' ||
    !('certificate_fingerprint' in root.environment) ||
    typeof root.environment.certificate_fingerprint !== 'string' ||
    !root.environment.certificate_fingerprint ||
    !('server_pid' in root.environment) ||
    !Number.isSafeInteger(root.environment.server_pid) ||
    Number(root.environment.server_pid) <= 0
  )
    throw new Error('Invalid server observation');
  const inventory = await readBootstrapInventory(exec, signal);
  const after = await readBootstrapApi(exec, '/1.0', signal);
  if (
    typeof after !== 'object' ||
    after === null ||
    !('auth' in after) ||
    after.auth !== 'trusted' ||
    !('config' in after) ||
    JSON.stringify(after.config) !== JSON.stringify(root.config) ||
    !('environment' in after) ||
    typeof after.environment !== 'object' ||
    after.environment === null ||
    !('server_version' in after.environment) ||
    after.environment.server_version !== root.environment.server_version ||
    !('server_clustered' in after.environment) ||
    after.environment.server_clustered !== root.environment.server_clustered ||
    !('certificate_fingerprint' in after.environment) ||
    after.environment.certificate_fingerprint !== root.environment.certificate_fingerprint ||
    !('server_pid' in after.environment) ||
    after.environment.server_pid !== root.environment.server_pid
  )
    throw new Error('Daemon changed during inventory');
  const scoped = inventory.scoped.find((entry) => entry.project === 'default');
  if (!scoped) throw new Error('Missing default project');
  const all = (
    key:
      | 'profiles'
      | 'networks'
      | 'networkAcls'
      | 'networkZones'
      | 'instances'
      | 'images'
      | 'imageAliases',
  ): readonly unknown[] => inventory.scoped.flatMap((entry) => entry[key]);
  // Host interfaces are visible in the API but are not LXD database resources.
  // Preserve them in requested state for name-conflict detection; only managed
  // networks contribute to the pristine database observation.
  const managedNetworks = all('networks').filter((network) => {
    if (
      typeof network !== 'object' ||
      network === null ||
      Array.isArray(network) ||
      !('name' in network) ||
      typeof network.name !== 'string' ||
      !network.name ||
      !('managed' in network) ||
      typeof network.managed !== 'boolean'
    )
      throw new Error('Invalid network observation');
    return network.managed;
  });
  return {
    identity: {
      fingerprint: root.environment.certificate_fingerprint,
      pid: Number(root.environment.server_pid),
    },
    requested: {
      config: root.config,
      projects: inventory.projects,
      storagePools: inventory.storagePools,
      profiles: scoped.profiles,
      networks: scoped.networks,
    },
    pristine: {
      version: root.environment.server_version,
      clustered: root.environment.server_clustered,
      config: root.config,
      projects: inventory.projects,
      storagePools: inventory.storagePools,
      certificates: inventory.certificates,
      authGroups: inventory.authGroups,
      identities: inventory.identities,
      identityProviderGroups: inventory.identityProviderGroups,
      operations: inventory.operations,
      profiles: all('profiles'),
      networks: managedNetworks,
      networkAcls: all('networkAcls'),
      networkZones: all('networkZones'),
      instances: all('instances'),
      images: all('images'),
      imageAliases: all('imageAliases'),
    },
  };
}
