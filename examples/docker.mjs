/** Docker beta outside 0.1.0. Run in a dedicated namespace on a trusted
 * Linux Engine. Only --run-exclusive authorizes a fresh, quiescent name.
 * Leave the publication available for inspection even on hook failure. */
import { readFileSync } from 'node:fs';
import process from 'node:process';
import console from 'node:console';
import { createDockerDriver, createLocalExec, parseDockerTemplate } from 'container-pods';

const parsed = parseDockerTemplate(readFileSync('devcontainer.json', 'utf8'));
if (!parsed.ok) throw Error(parsed.error);
const plan = parsed.value;
if (plan.source.kind !== 'image' || plan.settings || plan.mounts?.length)
  throw Error('Use a local image with no settings or binds for this example');
console.log(plan.honouredKeys, plan.ignoredKeys);
if (process.argv[2] === '--run-exclusive') {
  const {
    POD_SOCKET: socket,
    POD_ENGINE: daemonId,
    POD_PYTHON: python,
    POD_DOCKERD: dockerd,
    POD_STATE: stateDirectory,
  } = process.env;
  if (!socket || !daemonId || !python || !dockerd || !stateDirectory)
    throw Error('Missing Engine configuration');
  const driver = createDockerDriver({
    exec: createLocalExec(),
    socket,
    daemonId,
    python,
    dockerd,
    stateDirectory,
    namespace: 'tutorial',
    timeoutMs: 30000,
    timeoutSeconds: 5,
    command: 'image',
    stopSignal: 'TERM',
    memorySwap: 'disabled',
    // The operator grants exclusive use for this single sequential invocation.
    authorize: () => ({ local: true, exclusive: true, quiescent: true }),
    canStart: () => true,
  });
  const name = 'workspace';
  const { instanceId } = await driver.createTemplate(plan, name);
  console.log(instanceId);
  const identity = { expectedInstanceId: instanceId };
  await driver.start(name, identity);
  const steps = await driver.runTemplateHooks(plan, name, instanceId);
  if (steps.some((step) => step.exitCode !== 0))
    throw Error('Check hook outcomes before granting further operations');
  if ((await driver.get(name, identity))?.status !== 'running')
    throw Error('Expected running workspace');
  console.log('Running', instanceId);
} else if (process.argv[2] !== '--plan') throw Error('Choose --plan or --run-exclusive');
