/**
 * Real lifecycle contract on each disposable Engine image store.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 * @see https://github.com/moby/moby/blob/v27.5.1/container/view.go#L328-L384
 * @see https://docs.kernel.org/admin-guide/cgroup-v2.html
 * @see https://man7.org/linux/man-pages/man7/signal.7.html
 */
import { resolveCreation } from '../../src/creation-resolution.js';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { readFile, mkdtemp, rm, readdir, stat, access, writeFile } from 'node:fs/promises';
import { DockerInventoryLimitError, DockerUnsupportedError } from '../../src/docker/scope.js';
import { parseApplyRequest, isApplyResultForRequest } from '../../src/settings.js';
import { it, expect } from 'vitest';
import { podDriverConformance } from '../../src/conformance.js';
import { createLocalExec } from '../../src/exec.js';
import { inspectDockerNode } from '../../src/docker/inspect.js';
import { dockerApply } from '../../src/docker/memory.js';
import { dockerAdmission, dockerRun } from '../../src/docker/admission.js';
import { dockerObservations } from '../../src/docker/observations.js';
import { dockerLifecycle } from '../../src/docker/lifecycle.js';
import { PodReplacedError, StartRefusedError, type PodDriver } from '../../src/pod-driver.js';

/** A normal exit can accompany stream cutoff when descendants retain output. */
interface DockerExecResult {
  /** Guest status corroborated by the Engine event and terminal inspection. */
  readonly exitCode: number;
  /** The Engine status does not establish a guest signal. */
  readonly signal: null;
  /** UTF-8 decoding of only the stdout bytes delivered by the Engine. */
  readonly stdout: string;
  /** UTF-8 decoding of only the stderr bytes delivered by the Engine. */
  readonly stderr: string;
  /** Engine-delivered stdout, potentially truncated after the two-second stream wait. */
  readonly stdoutBytes: Uint8Array;
  /** Engine-delivered stderr, potentially truncated after the two-second stream wait. */
  readonly stderrBytes: Uint8Array;
}

/** Preserve implemented signatures and fail on access to unavailable mechanisms. */
function guarded<T extends ReturnType<typeof dockerLifecycle>>(
  driver: T,
): T & Omit<PodDriver, keyof T> {
  return new Proxy(driver, {
    get(target, key) {
      if (!Object.hasOwn(target, key)) throw Error(String(key));
      return Reflect.get(target, key) as unknown;
    },
  }) as T & Omit<PodDriver, keyof T>;
}
const cases = [1, 2, 3, 4, 5, 6, 8, 9, 10, 25, 11, 12, 13, 16, 20, 23, 24, 27, 28, 29, 30];
it('accounts for every shared case exactly once', () => {
  // No pinned IPv4, TUN, runtime tmpfs for C21/C22 or archive failure injection.
  // Docker stop does not expose the bare admission-only behavior exercised by C32.
  const unsupported = [17, 18, 21, 22, 26, 32];
  const fabricated = [7, 14, 15, 19, 31];
  expect([...cases, ...unsupported, ...fabricated].map((n) => 'C' + String(n)).sort()).toEqual(
    podDriverConformance.map((c) => c.id).sort(),
  );
  expect(
    podDriverConformance
      .filter((c) => c.fabricated)
      .map((c) => c.id)
      .sort(),
  ).toEqual(fabricated.map((n) => 'C' + String(n)).sort());
});
it.skipIf(process.platform !== 'linux').each([...cases, 0, -1, -2, -3, -4])(
  'lifecycle case %i',
  async (number) => {
    const socket = process.env.DOCKER_TEST_SOCKET,
      python = process.env.DOCKER_TEST_PYTHON,
      image = process.env.DOCKER_TEST_IMAGE;
    if (process.env.GITHUB_ACTIONS !== 'true' || !socket || !python || !image)
      throw Error('Missing hosted fixture');
    const stateDirectory = '/run/pod-private/state';
    const connection = {
      socket,
      python,
      exec: createLocalExec(),
      stateDirectory,
      timeoutMs: 15000,
    };
    const observed = await inspectDockerNode(connection);
    if (!('engine' in observed) || observed.engine.status !== 'observed')
      throw Error('Missing Engine');
    const config = {
      ...connection,
      daemonId: observed.engine.id,
      ...(number === 27 || number === 28
        ? { memorySwap: 128 * 1024 ** 2, cgroupParent: 'system.slice' as const }
        : {}),
      namespace: 'case' + String(number),
      dockerd: '/opt/pod-engine/usr/bin/dockerd',
      authorize: () => ({ local: true, exclusive: true, quiescent: true }),
      command: ['/fixture', number === -3 ? 'cache' : 'exit'],
      stopSignal: 'USR1' as const,
      timeoutSeconds: 5,
      canStart: () => true,
    };
    /**
     * Docker returns only the bytes the Engine delivers. A background writer
     * keeping output open more than two seconds after exit can cause stream
     * cutoff and lost bytes even when the exit status is normal.
     */
    const guest = async (
      ...[pod, argv, settings]: Parameters<PodDriver['exec']>
    ): Promise<DockerExecResult> =>
      dockerAdmission(config)(pod, await dockerRun(config, pod), argv, settings);
    let attempts = 0;
    let trace: string | undefined;
    const driver = guarded(
      Object.assign(dockerLifecycle(config), dockerObservations(config), {
        exec: guest,
        apply: dockerApply({
          ...config,
          memorySwap: config.memorySwap ?? 'disabled',
          exec: (req) => {
            attempts++;
            // Record every mutating HTTP exchange, including repeats in one helper.
            const directory = trace;
            if (!directory) throw Error('Unexpected setting dispatch');
            return connection.exec({
              ...req,
              args: req.args?.map((a) =>
                a.replace(
                  '        dispatched = True',
                  `        with open('${directory}/requests','a') as log:
            print(json.dumps([method.decode(),path.decode(),json.loads(payload)]),file=log)
        dispatched = True`,
                ),
              ),
            });
          },
        }),
      }),
    );
    let count = 0;
    const fenced = {
      driver: guarded(
        dockerLifecycle({
          ...config,
          canStart: () => false,
          exec: (req) => {
            count++;
            return connection.exec(req);
          },
        }),
      ),
      commandCount: () => count,
    };
    const name = 'workspace';
    try {
      const cli = (...args: string[]) =>
        execFileSync('docker', ['--host', 'unix://' + socket, ...args], {
          encoding: 'utf8',
        }).trim();
      const physical = 'cp.' + config.namespace + '.' + name;
      const root = await stat(stateDirectory, { bigint: true });
      const binding = String(root.dev) + ':' + String(root.ino);
      const inspect = () =>
        cli(
          'inspect',
          '--format',
          '{{.Id}} {{index .Config.Labels "org.container-pods.state"}} {{.State.Status}} {{.State.ExitCode}}',
          physical,
        );
      if (number === -4) {
        const oversized = dockerLifecycle({
          ...config,
          exec: (req) =>
            connection.exec({
              ...req,
              args: req.args?.map((a) =>
                a.replace(
                  "    config = image['Config']",
                  "    config = image['Config']\n    config['Labels']={'large':'x'*2800000}",
                ),
              ),
            }),
        });
        await expect(
          oversized.create(image, name, { metadata: { key: 'x'.repeat(1500000) } }),
        ).rejects.toMatchObject({
          outcome: 'not-applied',
          cause: expect.any(RangeError) as unknown,
        });
        // The compact map fits inspect, but the unbound ports alone expand
        // into enough summary rows to make a named lookup unreadable.
        const token = 'x'.repeat(375000);
        let mapBytes = 1,
          summaryBytes = 1;
        for (let port = 1; port <= 56000; port++) {
          for (const protocol of ['tcp', 'udp']) {
            mapBytes += JSON.stringify(String(port) + '/' + protocol).length + 4; // colon, {}, separator
            summaryBytes += JSON.stringify({ PrivatePort: port, Type: protocol }).length + 1;
          }
        }
        expect(mapBytes + token.length).toBeLessThan(2 * 1024 ** 2);
        expect(summaryBytes + token.length).toBeGreaterThan(4 * 1024 ** 2);
        let probes = 0;
        const exposed = dockerLifecycle({
          ...config,
          exec: (req) => {
            // Never attempt to instantiate this configuration, even on regression.
            if (++probes !== 1) throw Error('Unexpected create dispatch');
            return connection.exec({
              ...req,
              args: req.args?.map((a) =>
                a
                  .replace(
                    "    config = image['Config']",
                    `    config = image['Config']
    config['ExposedPorts']={str(p)+'/'+proto:{} for p in range(1,56001) for proto in ('tcp','udp')}`,
                  )
                  .replace(
                    '    summary_bytes =',
                    '    require(inspect_bytes<=LIMIT//2)\n    summary_bytes =',
                  ),
              ),
            });
          },
        });
        await expect(exposed.create(image, name, { metadata: { token } })).rejects.toMatchObject({
          outcome: 'not-applied',
          cause: expect.any(RangeError) as unknown,
        });
        expect(probes).toBe(1);
        const limited = dockerLifecycle({
          ...config,
          exec: (req) =>
            connection.exec({
              ...req,
              args: req.args?.map((a) =>
                a.replace('    remaining = LIMIT', '    remaining = 8 if array else LIMIT'),
              ),
            }),
        });
        const metadata = { token: 'first', keep: '雪\n"\\' };
        const resolve = () => resolveCreation(driver, name, 'token', metadata.token);
        expect(await resolve()).toEqual({ status: 'absent' });
        // Lose the helper immediately after the Engine accepts create, before
        // any inspect, start, or possible follow-up metadata operation.
        let lost = false;
        const interrupted = dockerLifecycle({
          ...config,
          exec: async (req) => {
            const result = await connection.exec({
              ...req,
              args: req.args?.map((a) => a.replace("    ident = result['Id']", '    os._exit(94)')),
            });
            lost = result.exitCode === 94;
            return result;
          },
        });
        await expect(interrupted.create(image, name, { metadata })).rejects.toMatchObject({
          outcome: 'indeterminate',
        });
        expect(lost).toBe(true);
        const id = cli('inspect', '--format', '{{.Id}}', physical);
        expect(id).toMatch(/^[a-f0-9]{64}$/);
        const label = () =>
          JSON.parse(
            cli(
              'inspect',
              '--format',
              '{{index .Config.Labels "org.container-pods.metadata"}}',
              physical,
            ),
          ) as unknown;
        expect(label()).toEqual(metadata);
        await expect(limited.list()).rejects.toBeInstanceOf(DockerInventoryLimitError);
        expect(await resolve()).toEqual({ status: 'matching', instanceId: id });
        const adapter = { kind: driver.kind, get: driver.get };
        await expect(
          driver.setMetadata(name, { token: 'edited', extra: 'discard' }),
        ).rejects.toMatchObject({
          outcome: 'not-applied',
          cause: { message: 'Docker creation metadata is immutable' },
        });
        expect((await driver.get(name))?.metadata).toEqual(metadata);
        expect(await resolveCreation(adapter, name, 'token', 'first')).toEqual({
          status: 'matching',
          instanceId: id,
        });
        expect(await resolveCreation(adapter, name, 'token', 'edited')).toEqual({
          status: 'different',
          instanceId: id,
        });
        await driver.setMetadata(name, { extra: 'added' });
        const merged = {
          instanceId: id,
          creationInstanceId: id,
          metadata: { ...metadata, extra: 'added' },
        };
        expect(await driver.get(name)).toMatchObject(merged);
        expect(await driver.list()).toMatchObject([merged]);
        await expect(
          driver.setMetadata(name, { extra: 'x'.repeat(2 * 1024 ** 2) }),
        ).rejects.toMatchObject({
          outcome: 'not-applied',
          cause: expect.any(RangeError) as unknown,
        });
        expect(await driver.get(name)).toMatchObject(merged);
        expect(label()).toEqual(metadata);
        expect(await resolve()).toEqual({ status: 'matching', instanceId: id });
        await driver.remove(name, { expectedInstanceId: id });
        expect(await resolve()).toEqual({ status: 'absent' });
        const other = dockerLifecycle(config);
        await other.launch(image, name, { metadata: { token: 'other' } });
        const replacement = cli('inspect', '--format', '{{.Id}}', physical);
        expect(replacement).not.toBe(id);
        expect(label()).toEqual({ token: 'other' });
        await expect(other.setMetadata(name, { token: 'first' })).rejects.toMatchObject({
          outcome: 'not-applied',
        });
        expect(await resolve()).toEqual({ status: 'different', instanceId: replacement });
      } else if (number === -3) {
        await expect(driver.samples(name)).rejects.toThrow();
        await driver.create(image, name);
        expect(await driver.samples(name)).toEqual({});
        await driver.start(name);
        const pid = cli('inspect', '--format', '{{.State.Pid}}', physical);
        const group = (await readFile('/proc/' + pid + '/cgroup', 'utf8')).trim().split('0::')[1];
        if (!group?.includes((await driver.get(name))?.instanceId ?? 'missing'))
          throw Error('Missing guest cgroup');
        const path = '/sys/fs/cgroup' + group;
        const cpu = async () =>
          BigInt(
            (await readFile(path + '/cpu.stat', 'utf8')).match(/^usage_usec (\d+)$/m)?.[1] ??
              'invalid',
          ) * 1000n;
        const memory = async () => Number(await readFile(path + '/memory.current', 'utf8'));
        // Wait for dirty file pages to reach the inactive file list. A
        // working-set calculation would subtract these charged bytes.
        const inactive = async () =>
          Number(
            (await readFile(path + '/memory.stat', 'utf8')).match(/^inactive_file (\d+)$/m)?.[1],
          );
        for (let i = 0; i < 100 && (await inactive()) < 8 * 1024 ** 2; i++) await delay(20);
        expect(await inactive()).toBeGreaterThanOrEqual(8 * 1024 ** 2);
        const first = await memory();
        const before = await cpu();
        const sample = await driver.samples(name);
        expect(sample.cpuNanoseconds).toBeGreaterThanOrEqual(before);
        expect(sample.cpuNanoseconds).toBeLessThanOrEqual(await cpu());
        const last = await memory();
        expect(sample.memoryBytes).toBeGreaterThanOrEqual(Math.min(first, last));
        expect(sample.memoryBytes).toBeLessThanOrEqual(Math.max(first, last));
        expect(Object.keys(sample).sort()).toEqual(['cpuNanoseconds', 'memoryBytes']);
        // Alter only the evidence in the actual helper, retaining the live
        // identity, lock and stats requests.
        const fault = (anchor: string, insert: string) =>
          dockerObservations({
            ...config,
            exec: (req) =>
              connection.exec({
                ...req,
                args: req.args?.map((a) => a.replace(anchor, insert + anchor)),
              }),
          }).samples(name);
        const decode = '    return counters(stats,ident,name,token)';
        expect(
          await fault('        handle = os.pidfd_open', '        raise ProcessLookupError()\n'),
        ).toEqual({});
        expect(
          await fault(
            decode,
            "    stats.update(cpu_stats={'cpu_usage':{'total_usage':0}},memory_stats={'usage':0})\n",
          ),
        ).toEqual({});
        expect(
          await fault(decode, "    stats.pop('cpu_stats'); stats.pop('memory_stats')\n"),
        ).toEqual({});
        expect(
          (await fault(decode, "    stats['cpu_stats']['cpu_usage']['total_usage']=2**64-1\n"))
            .cpuNanoseconds,
        ).toBe(2n ** 64n - 1n);
        for (const change of [
          "stats['os_type']='windows'",
          "stats['name']='/different'",
          "stats['read']='2000-01-01T00:00:00Z'",
          "stats['id']='0'*64",
          "stats['memory_stats']['usage']=1.5",
          "stats['cpu_stats']['cpu_usage']['total_usage']=True",
          "stats['read']='0001-01-01T00:00:00Z'",
        ])
          await expect(fault(decode, '    ' + change + '\n')).rejects.toThrow();
        await expect(
          fault('    require(run_token(after)', "    after['State']['Pid']+=1\n"),
        ).rejects.toThrow();
        await expect(
          fault(
            '    require(run_token(after)',
            "    after['State']['StartedAt']='2000-01-01T00:00:00Z'\n",
          ),
        ).rejects.toThrow();
        // Bypass the cooperating lock to change runs between the two reads.
        const dir = await mkdtemp('/run/sample-');
        try {
          const result = expect(
            fault(
              '    after = read_engine',
              `    open('${dir}/ready','w').close()
    while not os.path.exists('${dir}/go'): time.sleep(0.01)
`,
            ),
          ).rejects.toThrow();
          for (let i = 0; i < 300; i++) {
            try {
              await access(dir + '/ready');
              break;
            } catch {
              await delay(10);
            }
          }
          await access(dir + '/ready');
          cli('restart', physical);
          await writeFile(dir + '/go', '');
          await result;
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
        await driver.pause(name);
        expect(await driver.samples(name)).toEqual({});
        await driver.resume(name);
        await driver.stop(name, { timeoutSeconds: 5 });
        expect(await driver.samples(name)).toEqual({});
        const expectedInstanceId = (await driver.get(name))?.instanceId;
        if (!expectedInstanceId) throw Error('Missing original');
        await driver.remove(name);
        await expect(driver.samples(name, { expectedInstanceId })).rejects.toBeInstanceOf(
          PodReplacedError,
        );
        await driver.launch(image, name);
        const actualInstanceId = (await driver.get(name))?.instanceId;
        expect(actualInstanceId).toBeTruthy();
        await expect(driver.samples(name, { expectedInstanceId })).rejects.toMatchObject({
          name: 'PodReplacedError',
          expectedInstanceId,
          actualInstanceId,
        });
      } else if (number === -1) {
        // Pause inside the first creator's critical section. Engine name
        // uniqueness alone cannot make the second helper observe contention.
        const dir = await mkdtemp('/run/creators-');
        const waitFor = async (path: string) => {
          for (let i = 0; i < 400; i++) {
            try {
              await access(dir + path);
              return;
            } catch {
              await delay(10);
            }
          }
          throw Error('Creator barrier not reached');
        };
        const creator = (anchor: string, insert: string) =>
          dockerLifecycle({
            ...config,
            exec: (req) =>
              connection.exec({
                ...req,
                args: req.args?.map((a) => a.replace(anchor, insert + anchor)) ?? [],
              }),
          });
        const holder = creator(
          'result = transition()',
          "open('" +
            dir +
            "/held','w').close()\n            while not os.path.exists('" +
            dir +
            "/go'): time.sleep(0.01)\n            ",
        );
        const contender = creator(
          'fcntl.flock(fd',
          "try:\n                fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)\n            except BlockingIOError:\n                open('" +
            dir +
            "/blocked','w').close()\n            else:\n                raise ValueError()\n            ",
        );
        const attempts = [holder.create(image, name)];
        try {
          await waitFor('/held');
          attempts.push(contender.create(image, name));
          await waitFor('/blocked');
        } finally {
          await writeFile(dir + '/go', '');
          const results = await Promise.allSettled(attempts);
          await rm(dir, { recursive: true, force: true });
          expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
        }
        const first = (await driver.get(name))?.instanceId;
        if (!first) throw Error('Missing winner');
        expect(inspect()).toBe([first, binding, 'created', 0].join(' '));
        await driver.remove(name);
        await expect(
          driver.forceRemove(name, { expectedInstanceId: first }),
        ).rejects.toBeInstanceOf(PodReplacedError);
        await driver.create(image, name);
        const paused = dockerLifecycle({
          ...config,
          canStartIdentity: async () => {
            await driver.remove(name);
            await driver.launch(image, name);
            return true;
          },
        });
        await expect(paused.start(name)).rejects.toBeInstanceOf(PodReplacedError);
        const replacement = (await driver.get(name))?.instanceId;
        await expect(
          driver.forceRemove(name, { expectedInstanceId: first }),
        ).rejects.toBeInstanceOf(PodReplacedError);
        expect(inspect()).toBe([replacement, binding, 'running', 0].join(' '));
      } else if (number === -2) {
        for (const legacy of [true, false]) {
          const labels = legacy
            ? Object.entries({
                name,
                namespace: config.namespace,
                schema: '1',
                generation: 'a'.repeat(32),
                metadata: '{}',
              }).flatMap(([key, value]) => ['--label', 'org.container-pods.' + key + '=' + value])
            : [];
          const foreign = cli('create', '--name', physical, ...labels, image);
          try {
            for (const call of [
              () => driver.create(image, name),
              () => driver.start(name),
              () => driver.remove(name),
              () => driver.forceRemove(name),
            ]) {
              await expect(call()).rejects.toMatchObject({ outcome: 'indeterminate' });
              expect(cli('inspect', '--format', '{{.Id}} {{.State.Status}}', physical)).toBe(
                foreign + ' created',
              );
            }
          } finally {
            cli('rm', foreign);
          }
        }
      } else if (number) {
        const test = podDriverConformance.find((c) => c.id === 'C' + String(number));
        if (!test) throw Error('Missing case');
        await test.run({
          driver,
          unsupportedApply: { key: 'unknown', writes: () => attempts },
          fenced,
          image,
          name,
          timeoutSeconds: 5,
        });
        if (number === 27 || number === 28) {
          expect(attempts).toBe(0);
          const expectedInstanceId = (await driver.get(name))?.instanceId;
          if (!expectedInstanceId) throw Error('Missing publication');
          const mixed = parseApplyRequest({
            memoryMax: { action: 'set', value: 64 * 1024 ** 2 },
            cpuWeight: { action: 'set', value: 100 },
            nice: { action: 'clear' },
            extensions: { memoryMax: { action: 'clear' } },
          });
          if (!mixed.ok) throw Error(mixed.error);
          trace = await mkdtemp('/run/apply-');
          const result = await driver.apply(name, mixed.value, { expectedInstanceId });
          expect(attempts).toBe(1);
          expect(JSON.parse(await readFile(trace + '/requests', 'utf8'))).toEqual([
            'POST',
            '/v1.47/containers/' + expectedInstanceId + '/update',
            { Memory: 64 * 1024 ** 2, MemorySwap: config.memorySwap },
          ]);
          expect(isApplyResultForRequest(result, mixed.value)).toBe(true);
          expect(result).toMatchObject({
            memoryMax: { status: 'enforced' },
            cpuWeight: { status: 'unsupported' },
            nice: { status: 'unsupported' },
            extensions: { memoryMax: { status: 'unsupported' } },
          });
        }
      } else {
        await driver.create(image, name);
        await driver.setMetadata(name, { binding: 'original' });
        const alternate = await mkdtemp('/run/other-root-');
        try {
          const other = dockerLifecycle({ ...config, stateDirectory: alternate });
          await expect(other.setMetadata(name, { binding: 'changed' })).rejects.toBeInstanceOf(
            DockerUnsupportedError,
          );
          await expect(other.forceRemove(name)).rejects.toMatchObject({ outcome: 'indeterminate' });
          await expect(other.start(name)).rejects.toThrow();
          expect(await readdir(alternate)).toEqual([]);
          expect(await driver.get(name)).toMatchObject({
            status: 'stopped',
            metadata: { binding: 'original' },
          });
        } finally {
          await rm(alternate, { recursive: true, force: true });
        }
        // Lifecycle identity and state must remain usable without metadata reads.
        const unreadable: typeof connection.exec = (req) =>
          connection.exec({
            ...req,
            args:
              req.args?.map((arg) =>
                arg.replace('def overrides(path):', 'def overrides(path):\n    raise ValueError()'),
              ) ?? [],
          });
        const withoutMetadata = dockerLifecycle({ ...config, exec: unreadable });
        await expect(withoutMetadata.get(name)).rejects.toThrow();
        await withoutMetadata.start(name);
        await withoutMetadata.pause(name);
        await withoutMetadata.resume(name);
        await dockerLifecycle({
          ...config,
          canStartIdentity: () => true,
          exec: unreadable,
        }).restart(name);
        await driver.stop(name, { timeoutSeconds: 5 });
        await driver.remove(name);
        const idle = dockerLifecycle({ ...config, command: 'image' });
        await idle.launch(image, name);
        await expect(idle.stop(name, { timeoutSeconds: 1 })).rejects.toMatchObject({
          outcome: 'indeterminate',
          cause: { message: 'Docker operation timed out' },
        });
        expect((await idle.get(name))?.status).toBe('running');
        await idle.pause(name);
        await idle.start(name);
        await idle.forceStop(name);
        await idle.remove(name);
        await driver.launch(image, name);
        const original = (await driver.get(name))?.instanceId;
        await driver.stop(name, { timeoutSeconds: 5 });
        expect(inspect()).toBe([original, binding, 'exited', 0].join(' '));
        await driver.start(name);
        await driver.restart(name);
        expect(inspect()).toBe([original, binding, 'running', 0].join(' '));
        let calls = 0;
        const late = dockerLifecycle({
          ...config,
          canStartIdentity: (p) => Boolean(p.instanceId) && ++calls === 1,
        });
        const failure: unknown = await late.restart(name).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(StartRefusedError);
        expect(failure).toMatchObject({ outcome: 'indeterminate' });
        expect((await driver.get(name))?.status).toBe('stopped');
      }
    } finally {
      if (trace) await rm(trace, { recursive: true, force: true });
      for (const pod of await driver.list())
        if (pod.instanceId)
          await driver.forceRemove(pod.name, { expectedInstanceId: pod.instanceId });
    }
  },
);
