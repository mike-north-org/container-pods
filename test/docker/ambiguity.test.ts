/**
 * Interrupt actual hosted helper calls. Fresh readers must not finish or undo writes.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 * @see https://docs.kernel.org/admin-guide/cgroup-v2.html
 * @see https://man7.org/linux/man-pages/man2/rename.2.html
 */
import { inject, type Rewrite } from '../support/docker-injection.js';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { resolveCreation } from '../../src/creation-resolution.js';
import { dockerLifecycle } from '../../src/docker/lifecycle.js';
import { dockerAdmission, dockerRun } from '../../src/docker/admission.js';
import { dockerApply } from '../../src/docker/memory.js';
import { createLocalExec, type Exec } from '../../src/exec.js';
import { PodReplacedError } from '../../src/pod-driver.js';
import { parseApplyRequest } from '../../src/settings.js';

const mib = 1024 ** 2;
const name = 'workspace';
const initial = { metadata: { token: 'original' } };
const local = createLocalExec();

/** Only CI owns this disposable daemon and its cgroup hierarchy. */
function fixture() {
  const {
    DOCKER_TEST_SOCKET: socket,
    DOCKER_TEST_PYTHON: python,
    DOCKER_TEST_IMAGE: image,
    DOCKER_TEST_ID: daemonId,
  } = process.env;
  if (process.env.GITHUB_ACTIONS !== 'true' || !socket || !python || !image || !daemonId)
    throw Error('Hosted Engine required');
  const config = {
    socket,
    python,
    daemonId,
    exec: local,
    // A late Engine publication must never become another row's target.
    namespace: 'ambiguity-' + randomUUID(),
    stateDirectory: '/run/pod-private/state',
    dockerd: '/opt/pod-engine/usr/bin/dockerd',
    timeoutMs: 15000,
    authorize: () => ({ local: true, exclusive: true, quiescent: true }),
    command: ['/fixture', 'exit'],
    stopSignal: 'USR1' as const,
    timeoutSeconds: 5,
    canStart: () => true,
    cgroupParent: 'system.slice' as const,
    memorySwap: 128 * mib,
  };
  const driver = dockerLifecycle(config);
  const cli = (...args: string[]) =>
    execFileSync('docker', ['--host', 'unix://' + socket, ...args], { encoding: 'utf8' }).trim();
  // Snapshot independently, including orphan overrides left by an interrupted deletion.
  function snapshot() {
    const id = cli(
      'ps',
      '-aq',
      '--no-trunc',
      '--filter',
      `name=^/cp[.]${config.namespace}[.]workspace$`,
    );
    const files = readdirSync(config.stateDirectory)
      .sort()
      .map((file) => [file, readFileSync(config.stateDirectory + '/' + file, 'hex')]);
    const engine = id
      ? cli(
          'inspect',
          '--format',
          '{{.Id}} {{.State.Status}} {{.State.StartedAt}} {{json .ExecIDs}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}',
          id,
        )
      : '';
    return { id, files, engine };
  }
  async function observe(status: string, prior?: string) {
    const before = snapshot();
    // Audit even same-value writes and compensating changes. Trace each
    // helper independently so missing instrumentation cannot pass silently.
    const trace: Exec = async (request) => {
      const args = inject(request, 'observation audit', (source) =>
        source
          .replace(
            'def exchange(',
            `def audit(event,args):
    if event=='open':
        os.write(2,b'W' if args[2] & (os.O_WRONLY|os.O_RDWR|os.O_CREAT|os.O_TRUNC) else b'R')
    if event in ('os.rename','os.remove','os.mkdir','os.rmdir','os.chmod','os.truncate','os.link','os.symlink'):
        os.write(2,b'W')
__hit__(); sys.addaudithook(audit)
def exchange(`,
          )
          .replace(
            "    headers = b''",
            "    os.write(2,b'G' if method==b'GET' else b'W')\n    headers = b''",
          ),
      );
      const result = await local({ ...request, args });
      expect(result.stderr).toMatch(/^[RG]+$/);
      expect(result.stderr).toContain('G');
      expect(result.stderr).toContain('R');
      return result;
    };
    const fresh = dockerLifecycle({
      ...config,
      exec: trace,
      authorize: () => {
        throw Error('Read requested a grant');
      },
    });
    const row = await fresh.get(name);
    const resolution = await resolveCreation(fresh, name, 'token', 'original');
    expect(await fresh.get(name)).toEqual(row);
    expect(snapshot()).toEqual(before);
    if (status === 'absent') {
      expect(before.id).toBe('');
      expect(row).toBeUndefined();
      expect(resolution).toEqual({ status: 'absent' });
    } else {
      expect(before.id).toMatch(/^[a-f0-9]{64}$/);
      if (prior) expect(before.id).toBe(prior);
      expect(before.engine.startsWith(before.id + ' ' + status + ' ')).toBe(true);
      expect(row).toMatchObject({
        instanceId: before.id,
        creationInstanceId: before.id,
        rawStatus: status,
        metadata: initial.metadata,
      });
      expect(resolution).toEqual({ status: 'matching', instanceId: before.id });
    }
    return { row, ...before };
  }
  async function cleanup() {
    const id = (await driver.get(name))?.instanceId;
    if (id) await driver.forceRemove(name, { expectedInstanceId: id, discardPendingExecs: true });
  }
  return { cli, driver, config, image, observe, cleanup, snapshot };
}

/** Verify fault delivery outside the call, since the driver can absorb executor errors. */
function interrupt(target: string, transform: (source: Rewrite) => Rewrite) {
  const traces: string[] = [];
  const exec: Exec = async (request) => {
    const frame = JSON.parse(
      Buffer.from(request.stdin ?? '')
        .subarray(4)
        .toString(),
    ) as { action: string; verb?: string };
    if ((frame.action === 'lifecycle' ? frame.verb : frame.action) !== target)
      return local(request);
    const args = inject(request, target, transform);
    const result = await local({ ...request, args });
    traces.push(result.stderr);
    return result;
  };
  return {
    exec,
    verify: () => {
      expect(traces).toEqual(['fault']);
    },
  };
}
// Lose a successful response before the caller of exchange can use it.
const responseLine =
  "        return response(stream,path.startswith(b'/v1.47/containers/json?'),expected)";
function lose(source: Rewrite) {
  return source.replace(
    responseLine,
    `${responseLine.replace('return ', 'value = ')}
        if method!=b'GET':
            __hit__(); os.write(2,b'fault')
            raise ConnectionResetError()
        return value`,
  );
}

// Keep the final request byte in a separate transport process. It owns
// only the connected socket, so helper death releases every library lock.
function delayed(source: Rewrite, dir: string) {
  return source.replace(
    / {4}client\.sendall\((method\+[^\n]+)\)/,
    (_, wire: string) => `    wire = ${wire}
    if method!=b'GET':
        client.sendall(wire[:-1])
        if os.fork():
            __hit__(); os.write(2,b'fault')
            os._exit(93)
        os.dup2(client.fileno(),3)
        os.closerange(4,1048576)
        os.closerange(0,3)
        # Pin the unreaped child before readiness. Never reopen a saved PID.
        signal.alarm(20)
        sender = os.fork()
        if sender:
            os.close(3)
            import select
            handle = os.pidfd_open(sender)
            open('${dir}/ready','w').close()
            select.select([handle],[],[])
            os.waitpid(sender,0)
            open('${dir}/settled','w').close()
            os._exit(0)
        signal.alarm(15)
        while not os.path.exists('${dir}/release'):
            if os.path.exists('${dir}/cancel'): os._exit(0)
            time.sleep(0.01)
        os.write(3,wire[-1:])
        # Consume the framed reply to signal completion without waiting for keep-alive.
        import http.client
        reply = http.client.HTTPResponse(socket.socket(fileno=3))
        reply.begin()
        reply.read()
        open('${dir}/done','w').close()
        os._exit(0)
    client.sendall(wire)`,
  );
}

/** The response marker precedes process exit. Wait independently even when the
 * marker timed out. A sender that never got permission must discard its byte. */
async function settleSender(dir: string) {
  if (!existsSync(dir + '/release')) writeFileSync(dir + '/cancel', '');
  await expect.poll(() => existsSync(dir + '/settled'), { timeout: 21000 }).toBe(true);
}

const cases = [
  ['create', 'create', 'created'],
  ['launch', 'create', 'created'],
  ['launch', 'start', 'running'],
  ['start', 'start', 'running'],
  ['restart', 'stop', 'exited'],
  ['restart', 'start', 'running'],
  ['stop', 'stop', 'exited'],
  ['forceStop', 'forceStop', 'exited'],
  ['pause', 'pause', 'paused'],
  ['resume', 'resume', 'running'],
  ['remove', 'remove', 'absent'],
  ['forceRemove', 'forceRemove', 'absent'],
  ['setMetadata', 'metadata', 'running'],
  ['exec', 'admission', 'running'],
] as const;
const matrix = cases.flatMap(([operation, target, status]) => {
  const points =
    target === 'metadata' ? ['lost', 'before'] : ['lost', 'before', 'delayed', 'verification'];
  return points.map((point) => ({ operation, target, status, point }));
});
it.skipIf(process.platform !== 'linux').each(matrix)(
  '$operation / $target / $point',
  { timeout: 60000 },
  async ({ operation, target, status, point }) => {
    const dir = mkdtempSync('/run/ambiguity-');
    let settled = false;
    const pending = operation === 'stop' && point === 'lost';
    const { cli, driver, config, image, observe, cleanup, snapshot } = fixture();
    const fault = interrupt(
      target,
      point === 'before'
        ? (source) => {
            const anchor =
              target === 'metadata' ? '        os.replace(temp,path' : '        dispatched = True';
            return source.replace(
              anchor,
              "        __hit__(); os.write(2,b'fault')\n        os._exit(93)\n" + anchor,
            );
          }
        : point === 'delayed'
          ? (source) => delayed(source, dir)
          : point === 'verification'
            ? (source) => {
                // Break the first verification GET after a successful POST or DELETE.
                const anchor = '    global dispatched';
                return source.replace(
                  anchor,
                  `${anchor}
    if dispatched and method==b'GET':
        __hit__(); os.write(2,b'fault')
        raise OSError()`,
                );
              }
            : target === 'metadata'
              ? (source) =>
                  source.replace(
                    '        temp = None',
                    "        __hit__(); os.write(2,b'fault')\n        os._exit(93)",
                  )
              : lose,
    );
    const broken = { ...config, exec: fault.exec };
    const d = dockerLifecycle(broken);
    try {
      if (operation !== 'create' && operation !== 'launch') {
        if (operation === 'start' || operation === 'remove')
          await driver.create(image, name, initial);
        else if (pending)
          await dockerLifecycle({ ...config, command: ['/fixture', 'barrier'] }).launch(
            image,
            name,
            initial,
          );
        else await driver.launch(image, name, initial);
        if (operation === 'resume') await driver.pause(name);
        if (status === 'absent') await driver.setMetadata(name, { old: 'override' });
      }
      const prior = snapshot();
      if (pending) await expect.poll(() => cli('logs', prior.id)).toBe('ready');
      const options = { expectedInstanceId: prior.id };
      async function invoke() {
        switch (operation) {
          case 'create':
          case 'launch':
            return d[operation](image, name, initial);
          case 'stop':
            return d.stop(name, { ...options, timeoutSeconds: 5 });
          case 'setMetadata':
            return d.setMetadata(name, { changed: 'yes' }, options);
          case 'exec':
            return dockerAdmission(broken)(name, await dockerRun(config, name), [
              '/fixture',
              'ignore',
            ]);
          default:
            return d[operation](name, options);
        }
      }
      await expect(invoke()).rejects.toMatchObject({
        outcome: 'indeterminate',
        ...(operation === 'exec' ? { quiescent: false, instanceId: prior.id } : {}),
      });
      fault.verify();
      if (point === 'delayed') await expect.poll(() => existsSync(dir + '/ready')).toBe(true);
      if (point === 'before' || point === 'delayed') {
        const previous =
          target === 'create'
            ? 'absent'
            : target === 'start' && operation === 'restart'
              ? 'exited'
              : target === 'start' || target === 'remove'
                ? 'created'
                : target === 'resume'
                  ? 'paused'
                  : 'running';
        if (previous === 'exited')
          await expect
            .poll(() => snapshot().engine.split(' ')[1], { timeout: 5000 })
            .toBe('exited');
        const first = await observe(previous, prior.id);
        if (target === 'metadata') expect(first.row?.metadata.changed).toBeUndefined();
        if (target === 'admission') expect(first.engine).toBe(prior.engine);
        if (point === 'before') return;
        writeFileSync(dir + '/release', '');
        await expect.poll(() => existsSync(dir + '/done'), { timeout: 10000 }).toBe(true);
        // A deletion row may reuse its own name for a replacement below.
        await settleSender(dir);
        settled = true;
      }
      if (pending) {
        await expect.poll(() => cli('logs', prior.id)).toBe('ready\npending');
        await observe('running', prior.id);
        cli('kill', '--signal', 'USR2', prior.id);
      }
      // A signal acknowledgement can precede process exit.
      if (status === 'exited')
        await expect.poll(() => snapshot().engine.split(' ')[1], { timeout: 5000 }).toBe('exited');
      const after = await observe(status, prior.id);
      if (operation === 'setMetadata') expect(after.row?.metadata.changed).toBe('yes');
      if (operation === 'exec') expect(after.engine).toMatch(/\["[a-f0-9]{64}"\]/);
      if (operation === 'restart' && target === 'start')
        expect(after.engine).not.toBe(prior.engine);
      if (status === 'absent') {
        await driver.create(image, name, { metadata: { token: 'other' } });
        const replacement = snapshot();
        expect(replacement.id).not.toBe(prior.id);
        await expect(driver.start(name, options)).rejects.toBeInstanceOf(PodReplacedError);
        expect(await resolveCreation(driver, name, 'token', 'original')).toEqual({
          status: 'different',
          instanceId: replacement.id,
        });
        expect((await driver.get(name))?.metadata).toEqual({ token: 'other' });
        expect(snapshot()).toEqual(replacement);
      }
    } finally {
      if (point === 'delayed' && !settled) await settleSender(dir);
      // Sender exit cannot rule out an Engine request still in flight.
      // Leave an unresolved publication to disposable daemon teardown.
      const unresolved = existsSync(dir + '/release') && !existsSync(dir + '/done');
      rmSync(dir, { recursive: true, force: true });
      if (!unresolved) await cleanup();
    }
  },
);

/** Interrupt a framed POST or reproduce partial runtime state on the disposable leaf.
 * The rollback case restores only memory.max after a real paired update. */
it
  .skipIf(process.platform !== 'linux')
  .each(['disconnect', 'swap only', 'failed rollback', 'lost reply'])(
  'reads both halves after %s',
  async (scenario) => {
    const { driver, config, image, observe, cleanup, snapshot } = fixture();
    try {
      await driver.launch(image, name, initial);
      const id = snapshot().id;
      expect(id).toMatch(/^[a-f0-9]{64}$/);
      const leaf = '/sys/fs/cgroup/system.slice/docker-' + id + '.scope/';
      const pair = () =>
        ['memory.max', 'memory.swap.max'].map((file) =>
          Number(readFileSync(leaf + file, 'utf8').trim()),
        );
      async function apply(size: number, exec: Exec) {
        const parsed = parseApplyRequest({ memoryMax: { action: 'set', value: size * mib } });
        if (!parsed.ok) throw Error(parsed.error);
        return (
          await dockerApply({ ...config, exec })(name, parsed.value, { expectedInstanceId: id })
        ).memoryMax;
      }
      expect(await apply(64, local)).toEqual({ status: 'enforced' });
      expect(pair()).toEqual([64 * mib, 64 * mib]);
      const fault = interrupt('memory', (source) => {
        const send = '    client.sendall(method+';
        const after = "    if path==b'/version':";
        if (scenario === 'disconnect') {
          // Keep the declared length, then disconnect before sending the final byte.
          return source
            .replace(send, "    if method==b'POST': payload=payload[:-1]\n" + send)
            .replace(
              after,
              `    if method==b'POST':
        client.shutdown(socket.SHUT_WR)
        __hit__(); os.write(2,b'fault')
        raise ConnectionResetError()
${after}`,
            );
        }
        if (scenario === 'swap only')
          return source.replace(
            send,
            `    if method==b'POST':
        with open('${leaf}memory.swap.max','w') as control:
            control.write('${String(80 * mib)}')
        __hit__(); os.write(2,b'fault')
        raise OSError()
${send}`,
          );
        if (scenario === 'failed rollback')
          return source.replace(
            "        ack = response['Warnings']",
            `        with open('${leaf}memory.max','w') as control:
            control.write('${String(64 * mib)}')
        __hit__(); os.write(2,b'fault')
        raise OSError()
        ack = response['Warnings']`,
          );
        return lose(source);
      });
      const result = await apply(48, fault.exec);
      fault.verify();
      const stored = scenario === 'failed rollback' || scenario === 'lost reply';
      expect(result).toEqual({
        status: 'failed',
        error:
          'Docker memory update indeterminate' + (stored ? ' despite matching stored limits' : ''),
      });
      const live = [
        (scenario === 'lost reply' ? 48 : 64) * mib,
        (scenario === 'disconnect' ? 64 : 80) * mib,
      ];
      expect(pair()).toEqual(live);
      const after = await observe('running', id);
      expect(after.engine.split(' ').slice(-2).map(Number)).toEqual([
        (stored ? 48 : 64) * mib,
        128 * mib,
      ]);
      expect(pair()).toEqual(live);
      if (!stored) {
        // The caller reconciles after quiescence by authorizing the same pair again.
        expect(await apply(48, local)).toEqual({ status: 'enforced' });
        expect(pair()).toEqual([48 * mib, 80 * mib]);
      }
    } finally {
      await cleanup();
    }
  },
);
