/**
 * Interrupt actual hosted helper calls. Fresh readers must not finish or undo writes.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 * @see https://docs.kernel.org/admin-guide/cgroup-v2.html
 * @see https://man7.org/linux/man-pages/man2/rename.2.html
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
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
    namespace: 'ambiguity',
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
    const id = cli('ps', '-aq', '--no-trunc', '--filter', 'name=^/cp[.]ambiguity[.]workspace$');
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
    const fresh = dockerLifecycle({
      ...config,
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
  return { driver, config, image, observe, cleanup, snapshot };
}

/** Verify fault delivery outside the call, since the driver can absorb executor errors. */
function interrupt(target: string, transform: (source: string) => string) {
  const traces: string[] = [];
  const exec: Exec = async (request) => {
    const frame = JSON.parse(
      Buffer.from(request.stdin ?? '')
        .subarray(4)
        .toString(),
    ) as { action: string; verb?: string };
    if ((frame.action === 'lifecycle' ? frame.verb : frame.action) !== target)
      return local(request);
    const args = request.args?.map(transform);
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
function lose(source: string) {
  return source.replace(
    responseLine,
    `${responseLine.replace('return ', 'value = ')}
        if method!=b'GET':
            os.write(2,b'fault')
            raise ConnectionResetError()
        return value`,
  );
}

it.skipIf(process.platform !== 'linux').each([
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
] as const)('reobserves %s after losing %s', async (operation, target, status) => {
  const { driver, config, image, observe, cleanup, snapshot } = fixture();
  const fault = interrupt(
    target,
    target === 'metadata'
      ? (source) =>
          source.replace(
            '        temp = None',
            "        os.write(2,b'fault')\n        os._exit(93)",
          )
      : lose,
  );
  const broken = { ...config, exec: fault.exec };
  const d = dockerLifecycle(broken);
  try {
    if (operation !== 'create' && operation !== 'launch') {
      if (operation === 'start' || operation === 'remove')
        await driver.create(image, name, initial);
      else await driver.launch(image, name, initial);
      if (operation === 'resume') await driver.pause(name);
      if (status === 'absent') await driver.setMetadata(name, { old: 'override' });
    }
    const prior = snapshot();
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
    // A signal acknowledgement can precede process exit.
    if (status === 'exited')
      await expect.poll(() => snapshot().engine.split(' ')[1], { timeout: 5000 }).toBe('exited');
    const after = await observe(status, prior.id);
    if (operation === 'setMetadata') expect(after.row?.metadata.changed).toBe('yes');
    if (operation === 'exec') expect(after.engine).toMatch(/\["[a-f0-9]{64}"\]/);
    if (operation === 'restart' && target === 'start') expect(after.engine).not.toBe(prior.engine);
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
    await cleanup();
  }
});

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
        os.write(2,b'fault')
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
        os.write(2,b'fault')
        raise OSError()
${send}`,
          );
        if (scenario === 'failed rollback')
          return source.replace(
            "        ack = response['Warnings']",
            `        with open('${leaf}memory.max','w') as control:
            control.write('${String(64 * mib)}')
        os.write(2,b'fault')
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
    } finally {
      await cleanup();
    }
  },
);
