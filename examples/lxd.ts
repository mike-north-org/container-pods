/** Run locally; LXD may retain image-owned pool volumes and update image metadata. */
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Exec } from 'container-pods';
// prettier-ignore
import { createLocalExec, createLxdDriver, launchTemplate, parseApplyRequest, parseNodeProfile, parseTemplate, readNode } from 'container-pods';
/** Preserve operation and cleanup failures together. */
// prettier-ignore
export async function withCleanup(work: () => Promise<void>, cleanup: () => Promise<unknown[]>): Promise<void> {
  const errors: unknown[] = [];
  try { await work(); } catch (error) { errors.push(...(error instanceof AggregateError ? error.errors as unknown[] : [error])); }
  try { errors.push(...await cleanup()); } catch (error) { errors.push(error); }
  if (errors.length) throw new AggregateError(errors, 'Pod lifecycle or cleanup failed');
}
/** Attempt removal even when inventory fails, and confirm absence. */
// prettier-ignore
export async function cleanupPod(driver: { get(name: string): Promise<unknown>; forceRemove(name: string): Promise<void> }, name: string): Promise<unknown[]> {
  const errors: unknown[] = [];
  let present = true;
  try { present = (await driver.get(name)) !== undefined; } catch (error) { errors.push(error); }
  if (present) try { await driver.forceRemove(name); } catch (error) { errors.push(error); }
  try { if (await driver.get(name)) errors.push(new Error('Pod remains')); } catch (error) { errors.push(error); }
  return errors;
}
/** Pin discovery and CLI calls; force-local also covers Snap's LXD_CONF override. */
// prettier-ignore
export function localExec(exec: Exec, socket: string, config: string): Exec {
  return (request) => {
    const args = [...(request.args ?? [])];
    if (request.command === 'lxc') args.unshift('--force-local');
    if (request.command === 'env' && args[0] === 'LXC_ALIASES=1' && args[1] === 'lxc') args.splice(2, 0, '--force-local');
    return exec({ ...request, args, env: { ...process.env, ...request.env, LXD_SOCKET: socket, LXD_CONF: config } });
  };
}
/** Require acknowledged creation and independently observed configuration. */
// prettier-ignore
export function verifyProfile(status: string | undefined, observed: unknown): void {
  if (status !== 'created' || typeof observed !== 'object' || observed === null || !('config' in observed) || typeof observed.config !== 'object' || observed.config === null || !('environment.EXAMPLE' in observed.config) || observed.config['environment.EXAMPLE'] !== 'ready') throw new Error('Profile was not prepared');
}
/** Resolve a caller-selected local alias or fingerprint without fetching an image. */
// prettier-ignore
export function localImageFingerprint(value: unknown, selected: string): string {
  if (!Array.isArray(value)) throw new Error('Invalid local images');
  const matches: string[] = value.flatMap((item: unknown) => typeof item === 'object' && item !== null && 'fingerprint' in item && typeof item.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(item.fingerprint) && (item.fingerprint === selected || ('aliases' in item && Array.isArray(item.aliases) && item.aliases.some((alias: unknown) => typeof alias === 'object' && alias !== null && 'name' in alias && alias.name === selected))) ? [item.fingerprint] : []);
  if (matches.length !== 1 || !matches[0]) throw new Error('Local image not found or ambiguous');
  return matches[0];
}
/** Run the example; serialize changes to the chosen resource names. */
// prettier-ignore
export async function main(): Promise<void> {
  const { LXD_EXAMPLE_POOL: pool, LXD_EXAMPLE_IMAGE: image, LXD_EXAMPLE_SOCKET: socket, LXD_EXAMPLE_HELPER: helper } = process.env;
  if (!pool || !image || !socket || !['direct', 'sudo'].includes(helper ?? '')) throw new Error('Set LXD_EXAMPLE_POOL, LXD_EXAMPLE_IMAGE, LXD_EXAMPLE_SOCKET and LXD_EXAMPLE_HELPER (direct or sudo)');
  const config = await mkdtemp(join(tmpdir(), 'container-pods-lxd-'));
  await withCleanup(async () => { if (config.includes('$')) throw new Error('TMPDIR is incompatible: LXD_CONF cannot contain $'); await writeFile(join(config, 'config.yml'), 'default-remote: local\nremotes:\n  local:\n    addr: unix://\n', { mode: 0o600 });
  const local = localExec(createLocalExec(), socket, config);
  const lxc = async (args: string[]): Promise<string> => {
    const result = await local({ command: 'env', args: ['LXC_ALIASES=1', 'lxc', ...args] });
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout;
  };
  const driver = createLxdDriver({
    // The caller chooses whether the host-side helper uses passwordless sudo.
    exec: (request) => request.command === 'sh' && helper === 'sudo' ? local({ ...request, command: 'sudo', args: ['-n', 'sh', ...(request.args ?? [])] }) : local(request),
    project: 'default', canStart: () => true,
  });
  const name = `example-${randomBytes(8).toString('hex')}`, profileName = `${name}-profile`, fingerprint = localImageFingerprint(JSON.parse(await lxc(['query', '/1.0/images?recursion=1'])) as unknown, image);
  const listProfiles = async (): Promise<unknown[]> => {
    const list: unknown = JSON.parse(await lxc(['query', '/1.0/profiles?project=default&recursion=1']));
    if (!Array.isArray(list)) throw new Error('Invalid profile inventory');
    return list as unknown[];
  };
  const matches = (list: unknown[]) => list.filter((item) => typeof item === 'object' && item !== null && 'name' in item && item.name === profileName);
  if (matches(await listProfiles()).length || await driver.get(name)) throw new Error('Name already exists');
  let attemptedProfile = false, attemptedPod = false;
  await withCleanup(async () => {
    // Create a profile with a unique ownership marker and concrete guest configuration.
    const profile = parseNodeProfile({ profiles: [{ name: profileName, config: { 'environment.EXAMPLE': 'ready', 'user.example-owner': name }, devices: { root: { type: 'disk', path: '/', pool } } }] });
    if (!profile.ok) throw new Error(profile.error);
    attemptedProfile = true;
    const prepared = await driver.prepare(profile.value);
    if (prepared[0]?.status !== 'created') throw new Error(`Preparation failed: ${JSON.stringify(prepared[0])}`);
    verifyProfile(prepared[0].status, JSON.parse(await lxc(['query', `/1.0/profiles/${profileName}?project=default`])) as unknown);
    // Attach the prepared profile during creation, before the template starts the pod.
    const template = parseTemplate(JSON.stringify({ image: `local:${fingerprint}` }));
    if (!template.ok) throw new Error(template.error);
    const launch = await launchTemplate({ ...driver, create: async (_image, pod) => {
      attemptedPod = true; await lxc(['query', '/1.0/instances?project=default', '--request', 'POST', '--data', JSON.stringify({ name: pod, profiles: [profileName], source: { type: 'image', fingerprint } }), '--wait']);
      /* Exercise cleanup after acknowledged creation when requested by the caller. */ if (process.env.LXD_EXAMPLE_FAIL_AFTER_CREATE === '1') throw new Error('induced failure after instance creation');
      const observed: unknown = JSON.parse(await lxc(['query', `/1.0/instances/${pod}?project=default`])); if (typeof observed !== 'object' || observed === null || !('config' in observed) || typeof observed.config !== 'object' || observed.config === null || !('volatile.base_image' in observed.config) || observed.config['volatile.base_image'] !== fingerprint) throw new Error('Base image mismatch'); console.log(`base-image=${observed.config['volatile.base_image']}`);
    } }, template.value, name);
    const failed = launch.steps.find((step) => 'status' in step && step.status === 'failed');
    if (failed) throw new Error(`Template launch failed: ${JSON.stringify(failed)}`);
    if ((await driver.get(name))?.status !== 'running') throw new Error('Pod is not running');
    const environment = await driver.exec(name, ['/usr/bin/printenv', 'EXAMPLE']);
    if (environment.exitCode !== 0 || environment.stdout.trim() !== 'ready') throw new Error('Profile not in effect');
    console.log('running');
    // Apply explicit values and verify their status and guest cgroup values.
    const settings = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 }, cpuWeight: { action: 'set', value: 500 } });
    if (!settings.ok) throw new Error(settings.error);
    const applied = await driver.apply(name, settings.value);
    console.log(`memory=${applied.memoryMax?.status ?? 'missing'}`);
    console.log(`cpu=${applied.cpuWeight?.status ?? 'missing'}`);
    if (applied.memoryMax?.status !== 'enforced' || !['enforced', 'configured-only'].includes(applied.cpuWeight?.status ?? '')) throw new Error('Settings not applied');
    for (const [file, expected] of [['memory.max', '268435456'], ['cpu.weight', '500']] as const) {
      if (file === 'cpu.weight' && applied.cpuWeight?.status !== 'enforced') continue;
      const result = await driver.exec(name, ['cat', `/sys/fs/cgroup/${file}`]);
      if (result.exitCode !== 0 || result.stdout.trim() !== expected) throw new Error(`Unexpected ${file}`);
      console.log(`${file}=${result.stdout.trim()}`);
    }
    // Observe node capacity and pod usage, rejecting unavailable readings.
    const node = await readNode(local, { clock: Date.now });
    const usage = await driver.samples(name);
    if (node.memory.MemTotal === undefined || usage.memoryBytes === undefined || usage.cpuNanoseconds === undefined) throw new Error('Required observations unavailable');
    console.log(`node-memory=${String(node.memory.MemTotal)}`);
    console.log(`pod-memory=${String(usage.memoryBytes)}`);
    console.log(`pod-cpu=${String(usage.cpuNanoseconds)}`);
    // Stop gracefully, then remove and verify absence.
    await driver.stop(name, { timeoutSeconds: 60 });
    if ((await driver.get(name))?.status !== 'stopped') throw new Error('Pod did not stop');
    console.log('stopped');
    await driver.remove(name);
    if (await driver.get(name)) throw new Error('Pod remains');
    console.log('removed');
  }, async () => {
    // Remove a partially launched pod before its profile, retaining all errors.
    const errors = attemptedPod ? await cleanupPod(driver, name) : [];
    if (attemptedProfile) {
      let found: unknown[] | undefined;
      try { found = matches(await listProfiles()); } catch (error) { errors.push(error); }
      if (!found) try { found = matches(await listProfiles()); } catch (error) { errors.push(error); }
      if (found) try {
        if (found.length > 1) throw new Error('Ambiguous profile inventory');
        if (found.length) {
          const item = found[0];
          if (typeof item !== 'object' || item === null || !('config' in item) || typeof item.config !== 'object' || item.config === null || !('user.example-owner' in item.config) || item.config['user.example-owner'] !== name) throw new Error('Profile ownership unknown');
          await lxc(['query', `/1.0/profiles/${profileName}?project=default`, '--request', 'DELETE', '--wait']);
        }
      } catch (error) { errors.push(error); }
      try { if (matches(await listProfiles()).length) throw new Error('Profile remains'); } catch (error) { errors.push(error); }
    }
    return errors;
  });
  }, async () => { try { await rm(config, { recursive: true, force: true }); return []; } catch (error) { return [error]; } });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
