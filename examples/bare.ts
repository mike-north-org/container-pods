/** Run a bare pod. Set BARE_EXAMPLE_PYTHON and BARE_EXAMPLE_ROOT to absolute paths. */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  bareMacosBackground,
  createBareLinuxDriver,
  createBareMacosDriver,
  createLocalExec,
  inspectBareNode,
  parseApplyRequest,
  readNode,
} from 'container-pods';
import { readMacosNode } from 'container-pods/readers';

/** A guest-side priority, background and byte-exact image probe. */
export function bareProbe(macos: boolean): string {
  return macos
    ? "import ctypes, os, sys; lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True); ctypes.set_errno(0); mark = lib.getpriority(4, 0); assert ctypes.get_errno() == 0; print(os.getpriority(os.PRIO_PROCESS, 0)); print(mark); sys.stdout.flush(); sys.stdout.buffer.write(open('hello.txt','rb').read())"
    : "import os, sys; print(os.getpriority(os.PRIO_PROCESS, 0)); sys.stdout.flush(); sys.stdout.buffer.write(open('hello.txt','rb').read())";
}

/** Run the isolated bare-host example with caller-selected paths. */
export async function main(): Promise<void> {
  const python = process.env.BARE_EXAMPLE_PYTHON;
  const callerRoot = process.env.BARE_EXAMPLE_ROOT;
  if (!python || !callerRoot) throw new Error('Set BARE_EXAMPLE_PYTHON and BARE_EXAMPLE_ROOT');
  const exec = createLocalExec();
  // Isolate inspection artifacts and pod data from the caller's other files.
  const root = await mkdtemp(join(callerRoot, '.container-pods-example-'));
  const errors: unknown[] = [];
  try {
    // Inspection exercises a temporary lifecycle; keep exclusive use of the root.
    const inspection = await inspectBareNode({ exec, python, root });
    for (const name of ['os', 'python', 'root', 'ready'] as const) {
      const observation = inspection[name];
      if (observation.status !== 'ok')
        throw new Error(`Inspection ${name}: ${observation.status} ${observation.reason ?? ''}`);
    }
    console.log('inspection=ok');
    const macos = inspection.os.value === 'darwin';
    const driver = (macos ? createBareMacosDriver : createBareLinuxDriver)({
      exec,
      python,
      root,
      startFence: () => true,
    });
    const name = `example-${randomUUID()}`;
    if (await driver.get(name)) throw new Error('Pod already exists');
    // A folder image and the pod are owned by this invocation.
    const image = await mkdtemp(join(root, '.example-image-'));
    try {
      await writeFile(join(image, 'hello.txt'), 'hello from a bare pod\n');
      await driver.launch(image, name);
      if ((await driver.get(name))?.status !== 'running') throw new Error('Pod is not running');
      console.log('running');
      // Bare settings are stored for admission and verified by the guest launcher.
      const settings = parseApplyRequest({
        nice: { action: 'set', value: 19 },
        ...(macos ? { extensions: { [bareMacosBackground]: { action: 'set', value: true } } } : {}),
      });
      if (!settings.ok) throw new Error(settings.error);
      const applied = await driver.apply(name, settings.value);
      if (
        applied.nice?.status !== 'configured-only' ||
        (macos && applied.extensions?.[bareMacosBackground]?.status !== 'configured-only')
      )
        throw new Error('Settings not configured');
      const command = await driver.exec(name, [python, '-c', bareProbe(macos)]);
      const expected = macos ? '19\n1\nhello from a bare pod\n' : '19\nhello from a bare pod\n';
      if (command.exitCode !== 0 || command.stdout !== expected)
        throw new Error('Guest observations differ');
      const [priority, second, third] = command.stdout.trimEnd().split('\n');
      console.log('nice=enforced');
      console.log(`command=${priority ?? ''}`);
      if (macos) console.log(`background=${second ?? ''}`);
      console.log(`hello=${(macos ? third : second) ?? ''}`);
      // Read node capacity, boot identity, and workspace disk usage.
      const node = macos
        ? await readMacosNode(exec, { python, clock: Date.now })
        : await readNode(exec, { clock: Date.now });
      const memory = 'memory' in node ? node.memory.MemTotal : node.totalMemory;
      const usage = await driver.samples(name);
      if (
        memory === undefined ||
        node.bootId === undefined ||
        usage.diskBytes?.workspace === undefined
      )
        throw new Error('Required readings unavailable');
      console.log(`node-memory=${String(memory)}`);
      console.log(`boot-id=${node.bootId}`);
      console.log(`pod-disk=${String(usage.diskBytes.workspace)}`);
      // Stop admission before removing the pod.
      await driver.stop(name, { timeoutSeconds: 60 });
      if ((await driver.get(name))?.status !== 'stopped') throw new Error('Pod did not stop');
      console.log('stopped');
      await driver.remove(name);
      if (await driver.get(name)) throw new Error('Pod remains');
      console.log('removed');
    } catch (error) {
      errors.push(error);
    } finally {
      // Attempt pod and image cleanup independently and retain all failures.
      let exists = true;
      try {
        exists = (await driver.get(name)) !== undefined;
      } catch (error) {
        errors.push(error);
      }
      if (exists)
        try {
          await driver.forceRemove(name);
        } catch (error) {
          errors.push(error);
        }
      try {
        if (await driver.get(name)) errors.push(new Error('Pod remains'));
      } catch (error) {
        errors.push(error);
      }
      try {
        await rm(image, { recursive: true, force: true });
      } catch (error) {
        errors.push(error);
      }
    }
  } catch (error) {
    errors.push(error);
  } finally {
    try {
      await rm(root, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Bare example failed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
