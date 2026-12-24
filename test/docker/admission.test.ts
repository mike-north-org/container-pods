/**
 * Real ExecCreate and attached ExecStart against each hosted Linux store.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 * @see https://man7.org/linux/man-pages/man2/flock.2.html
 */
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { it, expect } from 'vitest';
import { dockerLifecycle } from '../../src/docker/lifecycle.js';
import { dockerAdmission } from '../../src/docker/admission.js';
import { createLocalExec, type Exec } from '../../src/exec.js';

/** Insert barriers or failure points without replacing any Engine responses. */
function instrument(anchor: string, replacement: string): Exec {
  const local = createLocalExec();
  return (request) => {
    const args = request.args?.map((arg) => arg.replace(anchor, replacement)) ?? [];
    if (!args.some((arg) => arg.includes(replacement)))
      throw Error('Missing instrumentation point');
    return local({ ...request, args });
  };
}
async function marker(path: string) {
  for (let i = 0; i < 500; i++) {
    try {
      const value = await readFile(path, 'utf8');
      if (value) return value;
    } catch {
      /* Wait for publication. */
    }
    await delay(10);
  }
  throw Error('Missing barrier');
}

it
  .skipIf(process.platform !== 'linux')
  .each([
    'race',
    'release',
    'loss',
    'refusal',
    'missing process',
    'changed run',
    'registration conflict',
  ])('binds admission to the running publication: %s', async (scenario) => {
  const {
    DOCKER_TEST_SOCKET: socket,
    DOCKER_TEST_PYTHON: python,
    DOCKER_TEST_IMAGE: image,
    DOCKER_TEST_ID: daemonId,
  } = process.env;
  if (process.env.GITHUB_ACTIONS !== 'true' || !socket || !python || !image || !daemonId)
    throw Error('Hosted Engine required');
  const dir = await mkdtemp('/run/admission-');
  const config = {
    socket,
    python,
    daemonId,
    stateDirectory: '/run/pod-private/state',
    namespace: 'admission',
    timeoutMs: 15000,
    dockerd: '/opt/pod-engine/usr/bin/dockerd',
    authorize: () => ({ local: true, exclusive: true, quiescent: true }),
    exec: createLocalExec(),
    command: ['/fixture', 'exit'],
    stopSignal: 'USR1' as const,
    timeoutSeconds: 5,
    canStart: () => true,
  };
  const driver = dockerLifecycle(config);
  const name = 'workspace',
    argv = ['/fixture', 'ignore'];
  try {
    await driver.launch(image, name);
    const id = (await driver.get(name))?.instanceId;
    if (!id) throw Error('Missing publication');
    const inspect = (path: string): unknown =>
      JSON.parse(
        execFileSync(
          'curl',
          [
            '-qfsS',
            '--max-time',
            '3',
            '--noproxy',
            '*',
            '--unix-socket',
            socket,
            'http://localhost/v1.47/' + path + '/json',
          ],
          { encoding: 'utf8' },
        ),
      );
    if (scenario === 'refusal') {
      const before = inspect('containers/' + id) as { ExecIDs: unknown };
      await expect(
        dockerAdmission({ ...config, stateDirectory: dir })(name, id, argv),
      ).rejects.toMatchObject({ outcome: 'not-applied' });
      expect(await readdir(dir)).toEqual([]);
      await expect(dockerAdmission(config)(name, 'a'.repeat(64), argv)).rejects.toMatchObject({
        outcome: 'not-applied',
      });
      await driver.pause(name);
      await expect(dockerAdmission(config)(name, id, argv)).rejects.toMatchObject({
        outcome: 'not-applied',
      });
      await driver.resume(name);
      expect(inspect('containers/' + id)).toMatchObject({ ExecIDs: before.ExecIDs });
      return;
    }
    if (scenario === 'registration conflict') {
      // Force a real Engine refusal after the last read, without using a
      // cooperating driver that would wait for the admission lock.
      const anchor = '    body = dict(Cmd=';
      const exec = instrument(
        anchor,
        "    open('" +
          dir +
          "/ready','w').write('ready')\n    while not os.path.exists('" +
          dir +
          "/go'): time.sleep(0.01)\n" +
          anchor,
      );
      const refused = expect(
        dockerAdmission({ ...config, exec })(name, id, argv),
      ).rejects.toMatchObject({ outcome: 'failed' });
      await marker(dir + '/ready');
      const before = inspect('containers/' + id) as { ExecIDs: unknown };
      execFileSync('docker', ['--host', 'unix://' + socket, 'pause', id]);
      try {
        await writeFile(dir + '/go', '');
        await refused;
        expect(inspect('containers/' + id)).toMatchObject({ ExecIDs: before.ExecIDs });
      } finally {
        execFileSync('docker', ['--host', 'unix://' + socket, 'unpause', id]);
      }
      return;
    }
    const record = "open('" + dir + "/registered','w').write(exec_id)";
    const anchor = '    attachment = start_exec(';
    const barrier =
      scenario === 'race'
        ? "\n    while not os.path.exists('" + dir + "/go'): time.sleep(0.01)"
        : scenario === 'loss'
          ? '\n    os.kill(os.getpid(),9)'
          : '';
    const exec =
      scenario === 'missing process'
        ? instrument(
            "pid = details['Pid']",
            "pid = 0\n        if details['Running'] and details['Pid']>0:\n            open('" +
              dir +
              "/live','w').write(exec_id)",
          )
        : scenario === 'changed run'
          ? instrument(
              "exec_id = created['Id']",
              "exec_id = created['Id']\n    " + record + '\n    run = (run[0]+1,run[1])',
            )
          : instrument(anchor, '    ' + record + barrier + '\n' + anchor);
    const result = dockerAdmission({
      ...config,
      exec,
      timeoutMs: scenario === 'missing process' ? 3500 : 15000,
    })(name, id, argv);
    if (scenario === 'missing process') {
      const uncertain = expect(result).rejects.toMatchObject({ outcome: 'indeterminate' });
      const live = await marker(dir + '/live');
      expect(inspect('exec/' + live)).toMatchObject({ Running: true, ContainerID: id });
      expect((await driver.pendingOperations(name)).pending).toBe(true);
      await uncertain;
      return;
    }
    if (scenario === 'loss' || scenario === 'changed run') {
      await expect(result).rejects.toMatchObject({ outcome: 'indeterminate' });
      const registered = await marker(dir + '/registered');
      expect(inspect('exec/' + registered)).toMatchObject({
        Running: false,
        Pid: 0,
        ContainerID: id,
      });
      return;
    }
    const registered = await marker(dir + '/registered');
    const state = (inspect('containers/' + id) as { State: { Pid: number; StartedAt: string } })
      .State;
    if (scenario === 'race') {
      expect(inspect('exec/' + registered)).toMatchObject({
        Running: false,
        Pid: 0,
        ContainerID: id,
      });
      const queued = dockerLifecycle({
        ...config,
        exec: instrument(
          'fcntl.flock(fd',
          "try:\n                fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)\n            except BlockingIOError:\n                open('" +
            dir +
            "/queued','w').write('blocked')\n            else:\n                raise ValueError()\n            fcntl.flock(fd",
        ),
      });
      const stop = queued.stop(name, { timeoutSeconds: 5 });
      expect(await marker(dir + '/queued')).toBe('blocked');
      await writeFile(dir + '/go', '');
      await stop;
      await driver.start(name);
    } else {
      for (let i = 0; i < 200 && (await driver.pendingOperations(name)).pending; i++)
        await delay(10);
      expect((await driver.pendingOperations(name)).pending).toBe(false);
      expect(inspect('exec/' + registered)).toMatchObject({ Running: true, ContainerID: id });
      await driver.stop(name, { timeoutSeconds: 5 });
    }
    const proof = await result;
    expect(proof).toMatchObject({
      instanceId: id,
      execId: registered,
      initPid: state.Pid,
      startedAt: state.StartedAt,
    });
    expect(proof.pid).toBeGreaterThan(0);
  } finally {
    const row = await driver.get(name);
    if (row?.instanceId) await driver.forceRemove(name, { expectedInstanceId: row.instanceId });
    await rm(dir, { recursive: true, force: true });
  }
});
