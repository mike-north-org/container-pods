/** Read global and project-scoped collections from the local daemon. */
import type { Exec } from '../exec.js';
import { readBootstrapApi } from './bootstrap-api.js';

/** A scoped inventory retains its project identity for later comparison. */
export interface ScopedBootstrapInventory {
  readonly project: string;
  readonly profiles: readonly unknown[];
  readonly networks: readonly unknown[];
  readonly networkAcls: readonly unknown[];
  readonly networkZones: readonly unknown[];
  readonly instances: readonly unknown[];
  readonly images: readonly unknown[];
  readonly imageAliases: readonly unknown[];
}

/** Raw, complete results of the collections read by this inventory operation. */
export interface BootstrapInventory {
  readonly projects: readonly unknown[];
  readonly storagePools: readonly unknown[];
  readonly certificates: readonly unknown[];
  readonly authGroups: readonly unknown[];
  readonly identities: readonly unknown[];
  readonly identityProviderGroups: readonly unknown[];
  readonly operations: Readonly<Record<string, unknown>>;
  readonly scoped: readonly ScopedBootstrapInventory[];
}

/** Read each collection without turning transport or envelope failure into absence. */
export async function readBootstrapInventory(
  exec: Exec,
  signal?: AbortSignal,
): Promise<BootstrapInventory> {
  const list = async (path: string): Promise<readonly unknown[]> => {
    const value = await readBootstrapApi(exec, path, signal);
    if (!Array.isArray(value)) throw new Error('Invalid inventory collection');
    return value as unknown[];
  };
  const projects = await list('/1.0/projects?recursion=1');
  const names = new Set<string>();
  for (const item of projects) {
    if (
      typeof item !== 'object' ||
      item === null ||
      Array.isArray(item) ||
      !('name' in item) ||
      typeof item.name !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(item.name) ||
      names.has(item.name)
    )
      throw new Error('Invalid project inventory');
    names.add(item.name);
  }
  if (!names.has('default')) throw new Error('Missing default project');
  const storagePools = await list('/1.0/storage-pools?recursion=1');
  const certificates = await list('/1.0/certificates?recursion=1');
  const authGroups = await list('/1.0/auth/groups?recursion=1');
  const identities = await list('/1.0/auth/identities?recursion=1');
  const identityProviderGroups = await list('/1.0/auth/identity-provider-groups?recursion=1');
  const operations = await readBootstrapApi(exec, '/1.0/operations?recursion=1', signal);
  if (typeof operations !== 'object' || operations === null || Array.isArray(operations))
    throw new Error('Invalid operation inventory');
  if (!Object.values(operations).every((entries: unknown) => Array.isArray(entries)))
    throw new Error('Invalid operation inventory');
  const scoped: ScopedBootstrapInventory[] = [];
  for (const project of names) {
    const query = `?project=${encodeURIComponent(project)}&recursion=1`;
    const profiles = await list(`/1.0/profiles${query}`);
    const networks = await list(`/1.0/networks${query}`);
    const networkAcls = await list(`/1.0/network-acls${query}`);
    const networkZones = await list(`/1.0/network-zones${query}`);
    const instances = await list(`/1.0/instances${query}`);
    const images = await list(`/1.0/images${query}`);
    const imageAliases = await list(`/1.0/images/aliases${query}`);
    scoped.push({
      project,
      profiles,
      networks,
      networkAcls,
      networkZones,
      instances,
      images,
      imageAliases,
    });
  }
  return {
    projects,
    storagePools,
    certificates,
    authGroups,
    identities,
    identityProviderGroups,
    operations: operations as Record<string, unknown>,
    scoped,
  };
}
