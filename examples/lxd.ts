/** Launch and clean up a pod on an initialized, locally accessible LXD node. */
import { randomBytes } from 'node:crypto';
import {
  createLocalExec,
  createLxdDriver,
  launchTemplate,
  parseApplyRequest,
  parseNodeProfile,
  parseTemplate,
  readNode,
} from 'container-pods';

// Live CPU weight observation needs permission to enter the host cgroup namespace.
// This executor uses passwordless sudo for the driver's host-side shell helper.
const local = createLocalExec();
const driver = createLxdDriver({
  exec: (request) =>
    request.command === 'sh'
      ? local({ ...request, command: 'sudo', args: ['-n', 'sh', ...(request.args ?? [])] })
      : local(request),
  project: 'default',
  canStart: () => true,
});
const name = `example-${randomBytes(8).toString('hex')}`;

// Require the initialized default profile; serialize preparation with other node changes.
const existing = await local({
  command: 'lxc',
  args: ['--project', 'default', 'profile', 'show', 'default'],
});
if (existing.exitCode !== 0) throw new Error('Initialize the default LXD profile first');
// Verify the node's existing default profile without changing it.
const profile = parseNodeProfile({ profiles: [{ name: 'default', config: {}, devices: {} }] });
if (!profile.ok) throw new Error(profile.error);
const prepared = await driver.prepare(profile.value);
if (prepared.length !== 1 || prepared[0]?.status !== 'present')
  throw new Error('Node is not prepared');
if (await driver.get(name)) throw new Error('Pod name already exists');

try {
  // Parse a devcontainer template and launch its LXD image.
  const template = parseTemplate('{ "image": "ubuntu-minimal:24.04" }');
  if (!template.ok) throw new Error(template.error);
  const launch = await launchTemplate(driver, template.value, name);
  if (launch.steps.some((step) => 'status' in step && step.status === 'failed'))
    throw new Error('Template launch failed');
  if ((await driver.get(name))?.status !== 'running') throw new Error('Pod is not running');
  console.log('running');

  // Apply explicit values after start so live enforcement can be observed.
  const settings = parseApplyRequest({
    memoryMax: { action: 'set', value: 268435456 },
    cpuWeight: { action: 'set', value: 500 },
  });
  if (!settings.ok) throw new Error(settings.error);
  const applied = await driver.apply(name, settings.value);
  console.log(`memory=${applied.memoryMax?.status ?? 'missing'}`);
  console.log(`cpu=${applied.cpuWeight?.status ?? 'missing'}`);
  if (applied.memoryMax?.status !== 'enforced' || applied.cpuWeight?.status !== 'enforced')
    throw new Error('Settings were not observed in effect');

  // Read both live cgroup values independently of the driver's apply report.
  for (const [file, expected] of [
    ['memory.max', '268435456'],
    ['cpu.weight', '500'],
  ] as const) {
    const observed = await driver.exec(name, ['cat', `/sys/fs/cgroup/${file}`]);
    if (observed.exitCode !== 0 || observed.stdout.trim() !== expected)
      throw new Error(`Unexpected ${file}: ${observed.stderr || observed.stdout}`);
    console.log(`${file}=${observed.stdout.trim()}`);
  }

  // Missing counters remain unknown; require the readings used here.
  const node = await readNode(local, { clock: Date.now });
  const usage = await driver.samples(name);
  if (
    node.memory.MemTotal === undefined ||
    usage.memoryBytes === undefined ||
    usage.cpuNanoseconds === undefined
  )
    throw new Error('Required observations unavailable');
  console.log(`node-memory=${String(node.memory.MemTotal)}`);
  console.log(`pod-memory=${String(usage.memoryBytes)}`);
  console.log(`pod-cpu=${String(usage.cpuNanoseconds)}`);

  // Stop gracefully before removing the stopped pod.
  await driver.stop(name, { timeoutSeconds: 60 });
  if ((await driver.get(name))?.status !== 'stopped') throw new Error('Pod did not stop');
  console.log('stopped');
  await driver.remove(name);
  if (await driver.get(name)) throw new Error('Pod remains');
  console.log('removed');
} finally {
  // A partially launched pod may still exist after any failed step.
  if (await driver.get(name)) await driver.forceRemove(name);
}
