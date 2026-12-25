/** Docker beta outside 0.1.0. Run in a dedicated namespace on a trusted
 * Linux Engine. Only --run-exclusive authorizes a fresh, quiescent name.
 * Leave the publication available for inspection even on hook failure. */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolveCreation } from 'container-pods';
import process from 'node:process';
import console from 'node:console';
import { createDockerDriver, createLocalExec, parseDockerTemplate } from 'container-pods';

const parsed = parseDockerTemplate(readFileSync('devcontainer.json', 'utf8'));
if (!parsed.ok) throw Error(parsed.error);
const plan = parsed.value;
if (plan.source.kind !== 'image' || plan.settings || plan.mounts?.length)
  throw Error('Use a full local image ID with no settings or binds for this example');
console.log(plan.honouredKeys, plan.ignoredKeys);
if (process.argv[2] === '--run-exclusive') {
  // The bundled placeholder permits offline planning only.
  if (plan.source.image === 'sha256:' + '0'.repeat(64))
    throw Error('Replace the sample ID with the full ID of a trusted local image');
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
  const token = randomUUID();
  console.log('Creation token', token);
  const cleanup = process.argv[3] === '--verify-and-remove';
  let instanceId;
  let failedHook;
  // Identity alone cannot prove an interrupted mutation has stopped.
  let settled = false;
  const failures = [];
  try {
    ({ instanceId } = await driver.createTemplate(plan, name, {
      metadata: { creationToken: token },
    }));
    console.log(instanceId);
    const identity = { expectedInstanceId: instanceId };
    await driver.start(name, identity);
    const steps = await driver.runTemplateHooks(plan, name, instanceId);
    settled = steps.every(
      (step) =>
        step.exitCode !== null || step.outcome === 'failed' || step.outcome === 'not-applied',
    );
    failedHook = steps.find((step) => step.exitCode !== 0);
    if (failedHook) throw Error('Hook failed');
    if ((await driver.get(name, identity))?.status !== 'running')
      throw Error('Expected running workspace');
    console.log('Running', instanceId);
    if (cleanup) {
      settled = false;
      const result = await driver.exec(name, ['/bin/cat', '/tmp/ready'], identity);
      settled = true;
      if (result.exitCode !== 0 || result.stdout !== 'ready\n') throw Error('Missing hook effect');
    }
  } catch (error) {
    if (error?.outcome === 'failed' || error?.outcome === 'not-applied') settled = true;
    failures.push(error);
    if (!settled) {
      try {
        console.log(
          'Reconcile before another grant',
          await resolveCreation(driver, name, 'creationToken', token),
        );
      } catch (observation) {
        failures.push(observation);
      }
    }
  }
  try {
    if (cleanup && settled && instanceId) {
      const current = await resolveCreation(driver, name, 'creationToken', token);
      if (current.status !== 'matching' || current.instanceId !== instanceId)
        throw Error('Cleanup identity changed');
      await driver.forceRemove(name, { expectedInstanceId: instanceId });
      if (await driver.get(name)) throw Error('Cleanup not confirmed');
      console.log('Removal confirmed', instanceId);
    }
  } catch (error) {
    failures.push(error);
  }
  // Only a verified guest exit may determine the tutorial's exit status.
  if (failedHook?.exitCode && failures.length === 1 && settled) {
    console.error('Hook', failedHook.hook, 'exited', failedHook.exitCode);
    process.exitCode = failedHook.exitCode;
  } else if (failures.length) throw new AggregateError(failures, 'Workspace example failed');
} else if (process.argv[2] !== '--plan') throw Error('Choose --plan or --run-exclusive');
