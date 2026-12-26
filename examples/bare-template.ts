/**
 * Launch a bare pod from a devcontainer template. The template's commands run
 * on this host as your account. Set BARE_EXAMPLE_PYTHON and BARE_EXAMPLE_ROOT
 * to absolute paths.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createBareLinuxDriver,
  createBareMacosDriver,
  createLocalExec,
  launchBareTemplate,
  parseBareTemplate,
} from 'container-pods';

const template = `{
  "name": "bare template example",
  "remoteEnv": { "GREETING": "hello from a template" },
  "userEnvProbe": "none",
  "onCreateCommand": "cat input.txt",
  "postCreateCommand": { "greet": "echo \\"$GREETING\\"" },
  "customizations": {
    "container-pods": { "settings": { "nice": { "action": "set", "value": 19 } } }
  }
}`;

const python = process.env.BARE_EXAMPLE_PYTHON;
const callerRoot = process.env.BARE_EXAMPLE_ROOT;
if (!python || !callerRoot) throw new Error('Set BARE_EXAMPLE_PYTHON and BARE_EXAMPLE_ROOT');
const parsed = parseBareTemplate(template);
if (!parsed.ok) throw new Error(parsed.error);

// Everything below lives in a directory owned by this invocation.
const base = await mkdtemp(join(callerRoot, '.container-pods-template-'));
try {
  const root = join(base, 'pods');
  const folder = join(base, 'folder');
  await mkdir(root);
  await mkdir(folder);
  await writeFile(join(folder, 'input.txt'), 'hello from the folder\n');
  const createDriver =
    process.platform === 'darwin' ? createBareMacosDriver : createBareLinuxDriver;
  const driver = createDriver({ exec: createLocalExec(), python, root, startFence: () => true });
  // The caller chooses the folder and decides to trust the template's commands.
  const { steps } = await launchBareTemplate(driver, parsed.value, 'example', {
    folder,
    allowHostCommands: true,
  });
  for (const step of steps) {
    if ('error' in step) throw new Error(`${step.kind}: ${step.error ?? ''}`);
    if ('exitCode' in step) {
      if (step.exitCode !== 0) throw new Error(`${step.hook} failed: ${step.stderr}`);
      console.log(`${step.hook}=${String(step.exitCode)} ${step.stdout.trimEnd()}`);
    } else console.log(`${step.kind}=ok`);
  }
  await driver.stop('example', { timeoutSeconds: 60 });
  await driver.remove('example');
  console.log('removed');
} finally {
  await rm(base, { recursive: true, force: true });
}
