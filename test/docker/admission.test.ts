/**
 * Real ExecCreate and attached ExecStart against each hosted Linux store.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 * @see https://github.com/moby/moby/blob/docker-v29.10.1/daemon/monitor.go
 * @see https://man7.org/linux/man-pages/man2/flock.2.html
 */
import { createDockerDriver } from 'container-pods';
import { inject } from '../support/docker-injection.js';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { it, expect } from 'vitest';
import { dockerLifecycle } from '../../src/docker/lifecycle.js';
import {
  DockerUncertainExecError,
  dockerRun,
  dockerAdmission,
} from '../../src/docker/admission.js';
import { createLocalExec, type Exec } from '../../src/exec.js';

/** Require a helper receipt, since transport loss has no captured streams. */
async function partial(call: Promise<unknown>) {
  const error: unknown = await call.catch((e: unknown) => e);
  if (!(error instanceof DockerUncertainExecError)) throw Error('Expected uncertain exec');
  expect(error).toHaveProperty('outcome', 'indeterminate');
  const output = error.untrustedOutput();
  if (!output) throw Error('Expected partial output');
  return output;
}

/** Insert barriers or failure points without replacing any Engine responses. */
function instrument(anchor: string, replacement: string): Exec {
  const local = createLocalExec();
  return (request) => {
    const args = inject(request, anchor, (arg) => arg.replace(anchor, replacement));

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
    'attach http error',
    'race',
    'unresolved',
    'upgrade',
    'replacement',
    'restart',
    'final',
    'substitution',
    'success',
    'ordered evidence',
    'fallback',
    'other build',
    'user',
    'terminal registration',
    'binary',
    'descendant',
    'raw',
    'diagnostic stdout',
    'diagnostic stderr',
    'diagnostic tty',
    'late diagnostic',
    'mode mismatch',
    'missing event',
    'replay',
    'attach failure',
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
    const run = await dockerRun(config, name);
    const invoke = dockerAdmission(config);
    if (scenario === 'attach http error') {
      // Keep the real registration and substitute a non-upgrade response before sending Start.
      const body = JSON.stringify({ message: 'engine detail', other: 'unrelated' });
      const wire = `HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: ${String(body.length)}\r\n\r\n${body}`;
      const anchor = '    body = json.dumps(options).encode()';
      const exec = instrument(
        anchor,
        `${anchor}
    import io
    __hit__(); stream = io.BytesIO(b${JSON.stringify(wire)})
    client = type('Sink',(),{'sendall':lambda self,data:None})()`,
      );
      const error = await dockerAdmission({ ...config, exec })(name, run, argv).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(DockerUncertainExecError);
      expect(error).toMatchObject({ outcome: 'indeterminate', quiescent: false, instanceId: id });
      expect(Object.getOwnPropertyDescriptor(error, 'providerDiagnostic')).toMatchObject({
        value: 'engine detail',
        enumerable: false,
      });
      return;
    }
    if (scenario === 'restart') {
      await driver.restart(name);
      expect(await dockerRun(config, name)).not.toEqual(run);
      const before = inspect('containers/' + id) as { ExecIDs: unknown };
      await expect(invoke(name, run, argv)).rejects.toMatchObject({ outcome: 'indeterminate' });
      expect(inspect('containers/' + id)).toMatchObject({ ExecIDs: before.ExecIDs });
      return;
    }
    if (scenario === 'ordered evidence') {
      // The final read must follow the event even if the attachment closed first.
      const exec = instrument(
        '    return details',
        `    if (__hit__() or ended_for_test()) and not os.path.exists('${dir}/die'):
        raise ValueError()
    return details`,
      );
      const observed: Exec = (req) =>
        exec({
          ...req,
          args: inject(req, 'ordered evidence', (arg) =>
            arg
              .replace(
                'def inspect_exec(',
                `def ended_for_test():
    return os.path.exists('${dir}/eof')
def inspect_exec(`,
              )
              .replace(
                '        finish()',
                `        finish()
        open('${dir}/eof','w').close()`,
              )
              .replace(
                '            return found',
                `            __hit__(); open('${dir}/die','w').close()
            return found`,
              ),
          ),
        });
      await expect(
        dockerAdmission({ ...config, exec: observed })(name, run, ['sh', '-c', 'exit 0']),
      ).resolves.toMatchObject({ exitCode: 0 });
      return;
    }
    if (scenario === 'other build') {
      const exec = instrument("commit = version['GitCommit']", "__hit__(); commit = '0000000'");
      await expect(dockerAdmission({ ...config, exec })(name, run, argv)).rejects.toMatchObject({
        outcome: 'indeterminate',
      });
      return;
    }
    if (scenario === 'fallback') {
      const exec = instrument('            return found', '            __hit__(); return 127');
      await expect(
        dockerAdmission({ ...config, exec })(name, run, ['sh', '-c', 'exit 126']),
      ).rejects.toMatchObject({ outcome: 'indeterminate' });
      return;
    }
    if (scenario === 'user') {
      const r = await invoke(name, run, ['sh', '-c', 'id -u; pwd'], {
        user: '1000:1000',
        cwd: '/bin',
      });
      expect(r).toMatchObject({ stdout: '1000\n/bin\n', exitCode: 0 });
      return;
    }
    if (scenario === 'terminal registration') {
      const exec = instrument(
        '    process = registration',
        `    __hit__(); registration['ExitCode']=0
    open('${dir}/registration','w').write(exec_id)
    process = registration`,
      );
      await expect(dockerAdmission({ ...config, exec })(name, run, argv)).rejects.toMatchObject({
        outcome: 'indeterminate',
      });
      expect(inspect('exec/' + (await marker(dir + '/registration')))).toMatchObject({
        Pid: 0,
        Running: false,
      });
      return;
    }
    if (scenario === 'descendant') {
      // The direct process exits while a child retains the output descriptor
      // beyond the pinned monitor's two-second stream wait.
      const result = await invoke(name, run, ['/fixture', 'descendant']);
      expect(result).toMatchObject({ exitCode: 0, signal: null, stdout: 'prefix', stderr: '' });
      expect(result.stdoutBytes).toEqual(Buffer.from('prefix'));
      return;
    }
    if (scenario === 'binary') {
      const stdin = Buffer.alloc(512 * 1024);
      for (let i = 0; i < stdin.length; i++) stdin[i] = i % 256;
      const r = await invoke(name, run, ['/fixture', 'duplex'], { stdin });
      expect(r.stdoutBytes.equals(Buffer.concat([Buffer.alloc(stdin.length, 255), stdin]))).toBe(
        true,
      );
      expect(r.stderrBytes.equals(Buffer.alloc(stdin.length, 128))).toBe(true);
      expect(r.exitCode).toBe(0);
      return;
    }
    if (scenario === 'raw') {
      const r = await invoke(name, run, ['sh', '-c', 'printf a; printf b >&2; exit 127'], {
        tty: true,
      });
      expect(r).toMatchObject({ stdout: 'ab', stderr: '', exitCode: 127, signal: null });
      return;
    }
    const attach = "    try:\n        response(stream,streaming='attach')";
    if (scenario === 'mode mismatch') {
      const exec = instrument(
        attach,
        `    __hit__(); request['tty']=True\n    open('${dir}/mode','w').write('changed')\n${attach}`,
      );
      // The router has upgraded in multiplexed mode. Empty output alone
      // would be valid in either mode.
      await expect(
        dockerAdmission({ ...config, exec })(name, run, ['sh', '-c', 'exit 0']),
      ).rejects.toMatchObject({ outcome: 'indeterminate' });
      expect(await readFile(dir + '/mode', 'utf8')).toBe('changed');
      return;
    }
    if (scenario === 'late diagnostic') {
      // Model the router appending its failure after a genuine exit. The
      // event and positive PID are both real and agree on the guest status.
      const anchor = '        outputs[channel].extend(data)';
      const exec = instrument(
        anchor,
        `${anchor}
        if outputs[0]==b'ok':
            __hit__(); outputs[0].extend(b'exec attach failed: fault\\r\\n')`,
      );
      await expect(
        dockerAdmission({ ...config, exec })(name, run, ['/fixture', 'delayed']),
      ).resolves.toMatchObject({ exitCode: 126, stdout: 'okexec attach failed: fault\r\n' });
      return;
    }
    if (scenario.startsWith('diagnostic ')) {
      const ordinary = createDockerDriver({ ...config, memorySwap: 'disabled' });
      const marker = 'exec attach failed';
      const stderr = scenario === 'diagnostic stderr';
      for (const data of [
        'welcome',
        ...Array.from(marker, (_, i) => marker.slice(0, i + 1)),
        marker + ': fault',
      ]) {
        const result = await ordinary.exec(
          name,
          ['sh', '-c', 'printf %s "$1"' + (stderr ? ' >&2' : '') + '; exit 126', 'sh', data],
          { tty: scenario === 'diagnostic tty', expectedInstanceId: id },
        );
        expect(result).toMatchObject({
          exitCode: 126,
          stdout: stderr ? '' : data,
          stderr: stderr ? data : '',
        });
      }
      return;
    }
    if (scenario === 'success') {
      const result = invoke(name, run, ['/fixture', 'delayed']);
      let live;
      for (let i = 0; i < 100; i++) {
        const [key] = (inspect('containers/' + id) as { ExecIDs: string[] | null }).ExecIDs ?? [];
        if (key) {
          const view = inspect('exec/' + key) as { Pid: number; Running: boolean };
          if (view.Pid > 0 && view.Running) {
            live = { execId: key, pid: view.Pid };
            break;
          }
        }
        await delay(10);
      }
      expect(live).toBeDefined();
      expect(await result).toMatchObject({ ...live, exitCode: 126, stdout: 'ok', signal: null });
      return;
    }
    if (scenario === 'replay') {
      // Force the subscriber to join after the immediate exit has already
      // been published. Only the Engine's history can supply this event.
      const open = 'subscription,events = subscribe(stack,ident,since)';
      const delayed = instrument(
        '        subscription.settimeout',
        `        while inspect_exec(exec_id,ident)['ExitCode'] is None:
            time.sleep(0.01)
        __hit__(); ${open}
        subscription.settimeout`,
      );
      const exec: Exec = (req) =>
        delayed({
          ...req,
          args: inject(req, 'defer subscription', (arg) => arg.replace(open, '__hit__()')),
        });
      await expect(
        dockerAdmission({ ...config, exec })(name, run, ['sh', '-c', 'exit 7']),
      ).resolves.toMatchObject({ exitCode: 7 });
      return;
    }
    if (scenario === 'missing event') {
      const exec = instrument("['exec_die','exec_detach']", "(__hit__() or ['exec_detach'])");
      await expect(
        dockerAdmission({ ...config, exec })(name, run, ['sh', '-c', 'exit 7']),
      ).rejects.toMatchObject({ outcome: 'indeterminate', quiescent: false, instanceId: id });
      return;
    }
    if (scenario === 'attach failure') {
      // Shut down the actual upgraded socket before delayed output reaches
      // the router. Its write fails while the guest still has a live PID.
      const exec = instrument(
        '            live = pid',
        `            live = pid
            __hit__(); client.shutdown(socket.SHUT_RD)
            open('${dir}/pid','w').write(exec_id)`,
      );
      const failure = expect(
        dockerAdmission({ ...config, exec })(name, run, ['/fixture', 'fault'], { tty: true }),
      ).rejects.toMatchObject({ outcome: 'indeterminate' });
      const key = await marker(dir + '/pid');
      expect(inspect('exec/' + key)).toMatchObject({ Running: true, ContainerID: id });
      await failure;
      expect(inspect('exec/' + key)).toMatchObject({ Running: false, ExitCode: 126 });
      return;
    }
    if (scenario === 'replacement') {
      const anchor = '        with locked(name):\n            current =';
      const exec = instrument(
        anchor,
        `        __hit__(); open('${dir}/ready','w').write('ready')
        while not os.path.exists('${dir}/go'): time.sleep(0.01)
` + anchor,
      );
      const result = dockerAdmission({ ...config, exec })(name, run, argv);
      await marker(dir + '/ready');
      await driver.forceRemove(name);
      await driver.launch(image, name);
      const actual = (await driver.get(name))?.instanceId;
      expect(actual).toBeTruthy();
      await writeFile(dir + '/go', '');
      await expect(result).rejects.toMatchObject({
        outcome: 'indeterminate',
        name: 'PodReplacedError',
        expectedInstanceId: id,
        actualInstanceId: actual,
      });
      return;
    }
    if (scenario === 'substitution') {
      const anchor = "    exec_id = created['Id']";
      const exec = instrument(
        anchor,
        anchor +
          `
    open('${dir}/one','w').write(exec_id)
    other=dict(body,Cmd=['/fixture','delayed'])
    __hit__(); exec_id=read_engine(b'/v1.47/containers/'+ident.encode()+b'/exec',b'POST',json.dumps(other).encode(),201)['Id']
    open('${dir}/two','w').write(exec_id)`,
      );
      await expect(dockerAdmission({ ...config, exec })(name, run, argv)).rejects.toMatchObject({
        outcome: 'indeterminate',
      });
      for (const path of ['/one', '/two'])
        expect(inspect('exec/' + (await marker(dir + path)))).toMatchObject({
          Pid: 0,
          Running: false,
          ExitCode: null,
        });
      return;
    }
    if (scenario === 'refusal') {
      const before = inspect('containers/' + id) as { ExecIDs: unknown };
      await expect(
        dockerAdmission({ ...config, stateDirectory: dir })(name, run, argv),
      ).rejects.toMatchObject({ outcome: 'indeterminate' });
      expect(await readdir(dir)).toEqual([]);
      await expect(
        dockerAdmission(config)(name, { ...run, instanceId: 'a'.repeat(64) }, argv),
      ).rejects.toMatchObject({
        outcome: 'indeterminate',
      });
      await driver.pause(name);
      await expect(dockerAdmission(config)(name, run, argv)).rejects.toMatchObject({
        outcome: 'indeterminate',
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
        "    __hit__(); open('" +
          dir +
          "/ready','w').write('ready')\n    while not os.path.exists('" +
          dir +
          "/go'): time.sleep(0.01)\n" +
          anchor,
      );
      // Compare with the exact JSON field independently of the receipt decoder.
      const echo: Exec = (req) =>
        exec({
          ...req,
          args: inject(req, 'registration body', (a) =>
            a.replace(
              '        error = HttpError(code)',
              `        __hit__(); open('${dir}/body','wb').write(body)
        error = HttpError(code)`,
            ),
          ),
        });
      const refused = dockerAdmission({ ...config, exec: echo })(name, run, argv).catch(
        (error: unknown) => error,
      );
      await marker(dir + '/ready');
      const before = inspect('containers/' + id) as { ExecIDs: unknown };
      execFileSync('docker', ['--host', 'unix://' + socket, 'pause', id]);
      try {
        await writeFile(dir + '/go', '');
        const failure = await refused;
        const body = JSON.parse(await readFile(dir + '/body', 'utf8')) as { message: string };
        expect(body.message).toMatch(/paused/i);
        expect(failure).toMatchObject({ outcome: 'failed', providerDiagnostic: body.message });
        expect(JSON.stringify(failure)).not.toContain(body.message);
        expect(inspect('containers/' + id)).toMatchObject({ ExecIDs: before.ExecIDs });
      } finally {
        execFileSync('docker', ['--host', 'unix://' + socket, 'unpause', id]);
      }
      return;
    }
    const record = "__hit__(); open('" + dir + "/registered','w').write(exec_id)";
    const anchor =
      scenario === 'unresolved'
        ? attach
        : scenario === 'upgrade'
          ? '    while True: # admission'
          : '    client, attachment = start_exec(';
    const barrier =
      scenario === 'unresolved' || scenario === 'race' || scenario === 'upgrade'
        ? "\n    while not os.path.exists('" + dir + "/go'): time.sleep(0.01)"
        : scenario === 'loss'
          ? '\n    os.kill(os.getpid(),9)'
          : '';
    const die = scenario === 'unresolved' ? '\n    os._exit(1)' : '';
    let exited: Promise<unknown> | undefined;
    const exec: Exec =
      scenario === 'final'
        ? instrument(
            '            live = pid',
            '            live = pid\n            ' +
              record +
              '\n            run = (run[0]+1,run[1])',
          )
        : scenario === 'missing process'
          ? (req) =>
              (exited = instrument(
                "pid = details['Pid']",
                "__hit__(); pid = 0\n        if details['Running'] and details['Pid']>0:\n            open('" +
                  dir +
                  "/live','w').write(exec_id)",
              )({ ...req, signal: undefined }))
          : scenario === 'changed run'
            ? instrument(
                "exec_id = created['Id']",
                "exec_id = created['Id']\n    " + record + '\n    run = (run[0]+1,run[1])',
              )
            : instrument(anchor, '    ' + record + barrier + die + '\n' + anchor);
    // Stall the Engine's request body read until the helper dies holding the lock.
    const result = dockerAdmission({
      ...config,
      exec:
        scenario === 'unresolved'
          ? (req) =>
              exec({
                ...req,
                args: inject(req, 'truncate start', (a) =>
                  a.replace('+body)', '+(__hit__() or body[:-1]))'),
                ),
              })
          : exec,
      timeoutMs: scenario === 'missing process' ? 3500 : 15000,
    })(name, run, argv);
    if (scenario === 'missing process') {
      const uncertain = expect(result).rejects.toMatchObject({ outcome: 'indeterminate' });
      const live = await marker(dir + '/live');
      expect(inspect('exec/' + live)).toMatchObject({ Running: true, ContainerID: id });
      expect((await driver.pendingOperations(name)).pending).toBe(true);
      await uncertain;
      expect(await Promise.race([exited, delay(2000).then(() => null)])).toMatchObject({
        signal: 'SIGALRM',
      });
      expect((await driver.pendingOperations(name)).pending).toBe(false);
      return;
    }
    if (scenario === 'final') {
      // Require the helper's rejection, so a timeout after skipping the
      // final run comparison cannot satisfy this test.
      expect(await partial(result)).toEqual({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
      expect(inspect('exec/' + (await marker(dir + '/registered')))).toMatchObject({
        Running: true,
      });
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
    // A concurrent stop can remove the terminal record. It cannot justify a
    // guest result without the same evidence as an uninterrupted run.
    const completion = result.catch((error: unknown) => {
      expect(error).toMatchObject({ outcome: 'indeterminate' });
      return null;
    });
    const registered = await marker(dir + '/registered');
    const state = (inspect('containers/' + id) as { State: { Pid: number; StartedAt: string } })
      .State;
    if (scenario === 'race' || scenario === 'upgrade' || scenario === 'unresolved') {
      if (scenario === 'race')
        expect(inspect('exec/' + registered)).toMatchObject({
          Running: false,
          Pid: 0,
          ContainerID: id,
        });
      const queued = dockerLifecycle({
        ...config,
        exec: instrument(
          'fcntl.flock(fd',
          "try:\n                fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)\n            except BlockingIOError:\n                __hit__(); open('" +
            dir +
            "/queued','w').write('blocked')\n            else:\n                raise ValueError()\n            fcntl.flock(fd",
        ),
      });
      const stop = queued.stop(name, { timeoutSeconds: 5 });
      expect(await marker(dir + '/queued')).toBe('blocked');
      await writeFile(dir + '/go', '');
      await expect(stop).rejects.toMatchObject({
        outcome: 'indeterminate',
        cause: { message: 'Pending Docker exec' },
      });
      if (scenario === 'unresolved') {
        expect(await completion).toBeNull();
        expect(inspect('exec/' + registered)).toMatchObject({
          Pid: 0,
          Running: false,
          ExitCode: null,
        });
        for (const call of [
          () => driver.restart(name),
          () => driver.forceStop(name),
          () => driver.forceRemove(name),
          () => driver.remove(name),
          () => driver.start(name),
        ])
          await expect(call()).rejects.toMatchObject({
            outcome: 'indeterminate',
            cause: { message: 'Pending Docker exec' },
          });
        return;
      }
    } else {
      for (let i = 0; i < 200 && (await driver.pendingOperations(name)).pending; i++)
        await delay(10);
      expect((await driver.pendingOperations(name)).pending).toBe(false);
      expect(inspect('exec/' + registered)).toMatchObject({ Running: true, ContainerID: id });
      await expect(driver.stop(name, { timeoutSeconds: 5 })).rejects.toMatchObject({
        outcome: 'indeterminate',
        cause: { message: 'Pending Docker exec' },
      });
    }
    await driver.forceStop(name, { discardPendingExecs: true, expectedInstanceId: id });
    const proof = await completion;
    if (!proof) return;
    expect(proof).toMatchObject({
      instanceId: id,
      execId: registered,
      initPid: state.Pid,
      startedAt: state.StartedAt,
    });
    expect(proof.pid).toBeGreaterThan(0);
  } finally {
    const row = await driver.get(name);
    if (row?.instanceId)
      await driver.forceRemove(name, {
        expectedInstanceId: row.instanceId,
        discardPendingExecs: true,
      });
    await rm(dir, { recursive: true, force: true });
  }
});
