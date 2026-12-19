/** Launch and clean up a pod on an initialized local LXD node. */
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  createLocalExec,
  createLxdDriver,
  launchTemplate,
  parseApplyRequest,
  parseNodeProfile,
  parseTemplate,
  readNode,
} from 'container-pods';

/** Preserve operation and cleanup failures together. */
// prettier-ignore
export async function withCleanup(work: () => Promise<void>, cleanup: () => Promise<unknown[]>): Promise<void> {
  const errors: unknown[] = [];
  try { await work(); } catch (error) { errors.push(error); }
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

/** Require the selected client remote to use a local Unix socket. */
// prettier-ignore
export async function requireLocalRemote(command: (args: string[]) => Promise<string>): Promise<void> {
  const name = (await command(['remote', 'get-default'])).trim();
  const remotes: unknown = JSON.parse(await command(['remote', 'list', '--format', 'json']));
  if (typeof remotes !== 'object' || remotes === null || !Object.hasOwn(remotes, name)) throw new Error('Cannot identify local remote');
  const remote: unknown = (remotes as Record<string, unknown>)[name];
  if (typeof remote !== 'object' || remote === null || !('Addr' in remote) || typeof remote.Addr !== 'string' || !(remote.Addr === 'unix://' || remote.Addr.startsWith('unix:///'))) throw new Error('Select a local LXD remote');
}

/** Require acknowledged creation and independently observed configuration. */
// prettier-ignore
export function verifyProfile(status: string | undefined, observed: unknown): void {
  if (status !== 'created' || typeof observed !== 'object' || observed === null || !('config' in observed) || typeof observed.config !== 'object' || observed.config === null || !('environment.EXAMPLE' in observed.config) || observed.config['environment.EXAMPLE'] !== 'ready') throw new Error('Profile was not prepared');
}

/** Run the example; serialize changes to the client configuration and resource names. */
// prettier-ignore
export async function main(): Promise<void> {
  const local = createLocalExec();
  const lxc = async (args: string[]): Promise<string> => {
    const result = await local({ command: 'env', args: ['LXC_ALIASES=1', 'lxc', ...args] });
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout;
  };
  // Refuse remote servers before any write; keep client configuration stable through cleanup.
  await requireLocalRemote(lxc);
  const driver = createLxdDriver({
    // Live CPU enforcement requires passwordless sudo for the host-side shell helper.
    exec: (request) => request.command === 'sh' ? local({ ...request, command: 'sudo', args: ['-n', 'sh', ...(request.args ?? [])] }) : local(request),
    project: 'default', canStart: () => true,
  });
  const name = `example-${randomBytes(8).toString('hex')}`;
  const profileName = `${name}-profile`;
  const listProfiles = async (): Promise<unknown[]> => {
    const list: unknown = JSON.parse(await lxc(['query', '/1.0/profiles?project=default&recursion=1']));
    if (!Array.isArray(list)) throw new Error('Invalid profile inventory');
    return list as unknown[];
  };
  const matches = (list: unknown[]) => list.filter((item) => typeof item === 'object' && item !== null && 'name' in item && item.name === profileName);
  if (matches(await listProfiles()).length || await driver.get(name)) throw new Error('Name already exists');
  let attemptedProfile = false;
  await withCleanup(async () => {
    // Create a profile with a unique ownership marker and concrete guest configuration.
    const profile = parseNodeProfile({ profiles: [{ name: profileName, config: { 'environment.EXAMPLE': 'ready', 'user.example-owner': name }, devices: {} }] });
    if (!profile.ok) throw new Error(profile.error);
    attemptedProfile = true;
    const prepared = await driver.prepare(profile.value);
    verifyProfile(prepared[0]?.status, JSON.parse(await lxc(['query', `/1.0/profiles/${profileName}?project=default`])) as unknown);
    // Attach the prepared profile during creation, before the template starts the pod.
    const template = parseTemplate('{ "image": "ubuntu-minimal:24.04" }');
    if (!template.ok) throw new Error(template.error);
    const launch = await launchTemplate({ ...driver, create: async (image, pod) => {
      await driver.create(image, pod);
      await lxc(['--project', 'default', 'profile', 'add', pod, profileName]);
    } }, template.value, name);
    if (launch.steps.some((step) => 'status' in step && step.status === 'failed')) throw new Error('Template launch failed');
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
    if (applied.memoryMax?.status !== 'enforced' || applied.cpuWeight?.status !== 'enforced') throw new Error('Settings not enforced');
    for (const [file, expected] of [['memory.max', '268435456'], ['cpu.weight', '500']] as const) {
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
    const errors = await cleanupPod(driver, name);
    if (attemptedProfile) try {
      const found = matches(await listProfiles());
      if (found.length > 1) throw new Error('Ambiguous profile inventory');
      if (found.length) {
        const item = found[0];
        if (typeof item !== 'object' || item === null || !('config' in item) || typeof item.config !== 'object' || item.config === null || !('user.example-owner' in item.config) || item.config['user.example-owner'] !== name) throw new Error('Profile ownership unknown');
        await lxc(['query', `/1.0/profiles/${profileName}?project=default`, '--request', 'DELETE', '--wait']);
      }
      if (matches(await listProfiles()).length) throw new Error('Profile remains');
    } catch (error) { errors.push(error); }
    return errors;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
