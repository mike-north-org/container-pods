/**
 * Paired Engine and kernel observations on both hosted stores.
 * @see https://man7.org/linux/man-pages/man2/pidfd_open.2.html
 * @see https://docs.kernel.org/admin-guide/cgroup-v2.html
 * @see https://docs.docker.com/engine/containers/resource_constraints/
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 */
import { inject, frameOf } from '../support/docker-injection.js';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { readFile, mkdtemp, rm, writeFile, access } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { dockerAdmission, dockerRun } from '../../src/docker/admission.js';
import { dockerObservations } from '../../src/docker/observations.js';
import { dockerApply } from '../../src/docker/memory.js';
import { parseDockerTemplate } from '../../src/docker/template.js';
import { dockerLifecycle } from '../../src/docker/lifecycle.js';
import { createLocalExec, type Exec } from '../../src/exec.js';
import { PodReplacedError } from '../../src/pod-driver.js';
import { parseApplyRequest } from '../../src/settings.js';

const mib = 1024 ** 2;
it.skipIf(process.platform !== 'linux').each([128 * mib, 64 * mib, 'unlimited' as const])(
  'verifies memory with combined limit %s',
  { timeout: 180_000 },
  async (memorySwap) => {
    const {
      DOCKER_TEST_SOCKET: socket,
      DOCKER_TEST_PYTHON: python,
      DOCKER_TEST_IMAGE: image,
      DOCKER_TEST_ID: daemonId,
    } = process.env;
    if (process.env.GITHUB_ACTIONS !== 'true' || !socket || !python || !image || !daemonId)
      throw Error('Hosted Engine required');
    const name = 'workspace',
      exec = createLocalExec();
    const config = {
      socket,
      python,
      daemonId,
      exec,
      namespace: 'memory',
      cgroupParent: 'system.slice' as const,
      memorySwap,
      stateDirectory: '/run/pod-private/state',
      dockerd: '/opt/pod-engine/usr/bin/dockerd',
      timeoutMs: 15000,
      authorize: () => ({ exclusive: true, local: true, quiescent: true }),
      command: ['/fixture', 'exit'],
      stopSignal: 'USR1' as const,
      timeoutSeconds: 5,
      canStart: () => true,
    };
    const driver = dockerLifecycle(config);
    async function apply(
      size: number,
      run: Exec = exec,
      swap: number | 'unlimited' = memorySwap,
      id?: string,
    ) {
      const request = parseApplyRequest({ memoryMax: { action: 'set', value: size } });
      if (!request.ok) throw Error(request.error);
      return (
        await dockerApply({ ...config, exec: run, memorySwap: swap })(
          name,
          request.value,
          id ? { expectedInstanceId: id } : undefined,
        )
      ).memoryMax;
    }
    const inspect = () =>
      execFileSync(
        'docker',
        [
          '--host',
          'unix://' + socket,
          'inspect',
          '--format',
          '{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.State.Pid}}',
          'cp.memory.workspace',
        ],
        { encoding: 'utf8' },
      ).trim();
    async function verify(size: number) {
      const [memory, total, pid] = inspect().split(' ');
      expect(memory).toBe(String(size));
      expect(total).toBe(memorySwap === 'unlimited' ? '-1' : String(memorySwap));
      const group = (await readFile('/proc/' + String(pid) + '/cgroup', 'utf8'))
        .trim()
        .split('0::')[1];
      expect(group).toContain((await driver.get(name))?.instanceId);
      const root = '/sys/fs/cgroup' + String(group);
      expect((await readFile(root + '/memory.max', 'utf8')).trim()).toBe(String(size));
      expect((await readFile(root + '/memory.swap.max', 'utf8')).trim()).toBe(
        memorySwap === 'unlimited' ? 'max' : String(memorySwap - size),
      );
    }
    // Insert faults only at the specified observation, retaining the real lock,
    // peer verification, Engine write and all other independent evidence.
    function fault(anchor: string, replace: string): Exec {
      return (req) => {
        const args = inject(req, anchor + replace, (a) => a.replace(anchor, replace));

        return exec({ ...req, args });
      };
    }
    try {
      await driver.create(image, name);
      const initial = inspect();
      const postGuard =
        (run: Exec): Exec =>
        async (req) => {
          // A write attempt must surface independently of the mapped outcome.
          const result = await run({
            ...req,
            args: inject(req, 'post guard', (a) =>
              a.replace(
                "    if method!=b'GET':\n        dispatched = True",
                "    if (__hit__() or b'GET')!=method:\n        os._exit(93)",
              ),
            ),
          });
          expect(result.exitCode).not.toBe(93);
          return result;
        };
      // A daemon-wide override is invisible in the empty container parent.
      // Confirm the actual hierarchy after proving no stopped POST was sent.
      if (process.env.DOCKER_PARENT_TEST === 'true') {
        await driver.remove(name);
        const { cgroupParent, ...defaults } = config;
        expect(cgroupParent).toBe('system.slice');
        const inherited = dockerLifecycle(defaults);
        await inherited.create(image, name);
        expect((await apply(32 * mib, postGuard(exec)))?.status).toBe('unsupported');
        await inherited.start(name);
        const pid = inspect().split(' ')[2];
        expect(await readFile('/proc/' + String(pid) + '/cgroup', 'utf8')).toContain(
          '0::/podtest.slice/docker-',
        );
        expect((await apply(32 * mib, postGuard(exec)))?.status).toBe('unsupported');
        await inherited.forceRemove(name);
        await driver.create(image, name);
      }
      const controllerRead = '        raw = read_at(leaf,key)';
      // Identify the actual open directory so the leaf fault cannot fire on
      // the parent, regardless of how many controls each probe reads.
      function controllerFault(code: string) {
        return postGuard(
          fault(
            controllerRead,
            "        parent = os.path.samestat(os.fstat(leaf),os.stat('/sys/fs/cgroup/system.slice'))\n" +
              code +
              '\n' +
              controllerRead,
          ),
        );
      }
      const parentIO = controllerFault(
        "        if parent: __hit__(); raise OSError(5,'parent read')",
      );
      const notApplied = { status: 'failed', error: 'Docker memory update not applied' };
      expect(await apply(32 * mib, parentIO)).toEqual(notApplied);
      // ENOENT after open loses mount evidence for an existing controller.
      const fdinfo = "    with open('/proc/self/fdinfo/'+str(fd),'rb') as info:";
      const lostMount = fault(
        fdinfo,
        `    if os.readlink('/proc/self/fd/'+str(fd)).endswith('/memory.swap.max'):
        __hit__(); raise FileNotFoundError()
${fdinfo}`,
      );
      expect(await apply(32 * mib, postGuard(lostMount))).toEqual(notApplied);
      const missingSwap = fault(
        controllerRead,
        "        if key=='memory.swap.max': __hit__(); raise FileNotFoundError()\n" +
          controllerRead,
      );
      expect((await apply(32 * mib, postGuard(missingSwap)))?.status).toBe('unsupported');
      const arch = "    page = os.sysconf('SC_PAGE_SIZE')";
      expect(
        (
          await apply(
            32 * mib,
            postGuard(
              fault(
                arch,
                arch + "\n    __hit__(); os.uname = lambda: type('Host',(),{'machine':'i686'})()",
              ),
            ),
          )
        )?.status,
      ).toBe('unsupported');
      if (memorySwap === 128 * mib) {
        const expectedInstanceId = (await driver.get(name))?.instanceId;
        if (!expectedInstanceId) throw Error('Missing publication');
        const opt = { expectedInstanceId };
        const request = parseApplyRequest({ memoryMax: { action: 'set', value: 32 * mib } });
        if (!request.ok) throw Error(request.error);
        // Check helper exits outside apply, which converts executor failures to outcomes.
        const exits: (number | null)[] = [];
        const noPost: Exec = async (req) => {
          const result = await postGuard(exec)(req);
          exits.push(result.exitCode);
          return result;
        };
        const denied = dockerApply({ ...config, exec: noPost, daemonId: daemonId + '-different' });
        expect((await denied(name, request.value, opt)).memoryMax?.status).toBe('unsupported');
        const absent = dockerApply({ ...config, exec: noPost });
        expect((await absent('never-created', request.value)).memoryMax).toEqual(notApplied);
        expect((await absent('never-created', request.value, opt)).memoryMax?.status).toBe(
          'conflict',
        );
        expect(exits).toEqual([0, 0, 0]);
        expect(inspect()).toBe(initial);
        const checks = await mkdtemp('/run/check-');
        const gate = "        if actual!=request['expected']:";
        const recorded = fault(
          gate,
          gate + "\n            __hit__(); open('" + checks + "/log','a').write(action+'\\n')",
        );
        const guarded = {
          ...config,
          exec: postGuard((req) =>
            frameOf(req).action === 'image-budget' ? exec(req) : recorded(req),
          ),
        };
        const d = dockerLifecycle(guarded);
        let attempts = 0;
        const set = dockerApply({
          ...guarded,
          exec: (req) => {
            attempts++;
            return guarded.exec(req);
          },
        });
        try {
          await driver.start(name);
          const originalRun = await dockerRun(config, name, opt);
          await driver.stop(name, { timeoutSeconds: 5, ...opt });
          await driver.remove(name);
          expect((await set(name, request.value, opt)).memoryMax?.status).toBe('conflict');
          expect(attempts).toBe(1);
          await driver.create(image, name);
          const replacement = (await driver.get(name))?.instanceId;
          expect(replacement).toBeTruthy();
          expect(replacement).not.toBe(expectedInstanceId);
          const plan = parseDockerTemplate(JSON.stringify({ image }));
          if (!plan.ok) throw Error(plan.error);
          const calls = {
            createTemplate: () => d.createTemplate(plan.value, name, opt),
            create: () => d.create(image, name, opt),
            launch: () => d.launch(image, name, opt),
            get: () => d.get(name, opt),
            observeCreation: () => d.observeCreation(name, opt),
            pendingOperations: () => d.pendingOperations(name, opt),
            setMetadata: () => d.setMetadata(name, { key: 'stale' }, opt),
            stop: () => d.stop(name, { ...opt, timeoutSeconds: 1 }),
            start: () => d.start(name, opt),
            restart: () => d.restart(name, opt),
            pause: () => d.pause(name, opt),
            resume: () => d.resume(name, opt),
            forceStop: () => d.forceStop(name, opt),
            remove: () => d.remove(name, opt),
            forceRemove: () => d.forceRemove(name, opt),
          };
          expect(Object.keys(calls).sort()).toEqual(
            Object.keys(d)
              .filter((k) => k !== 'list' && k !== 'kind')
              .sort(),
          );
          for (const call of Object.values(calls)) {
            await expect(call()).rejects.toBeInstanceOf(PodReplacedError);
          }
          expect((await set(name, request.value, opt)).memoryMax?.status).toBe('conflict');
          const identity = dockerLifecycle({ ...guarded, canStartIdentity: () => true });
          await expect(identity.start(name, opt)).rejects.toBeInstanceOf(PodReplacedError);
          await expect(dockerObservations(guarded).samples(name, opt)).rejects.toBeInstanceOf(
            PodReplacedError,
          );
          await expect(dockerRun(guarded, name, opt)).rejects.toBeInstanceOf(PodReplacedError);
          await expect(
            dockerAdmission(guarded)(name, originalRun, ['/bin/id']),
          ).rejects.toMatchObject({
            outcome: 'indeterminate',
            expectedInstanceId,
            actualInstanceId: replacement,
          });
          expect(attempts).toBe(2);
          expect((await readFile(checks + '/log', 'utf8')).trim().split('\n')).toEqual([
            'memory',
            ...Object.keys(calls).map(
              (k) =>
                (
                  ({
                    get: 'get',
                    observeCreation: 'creation',
                    pendingOperations: 'pending',
                    setMetadata: 'creation',
                  }) as Record<string, string>
                )[k] ?? 'lifecycle',
            ),
            'memory',
            'identity',
            'samples',
            'run',
            'admission',
          ]);
        } finally {
          await rm(checks, { recursive: true, force: true });
        }
        expect((await driver.get(name))?.metadata).toEqual({});
      }
      expect((await apply(32 * mib + 1))?.status).toBe('unsupported');
      expect((await apply(32 * mib, exec, 96 * mib))?.status).toBe('unsupported');
      expect(inspect()).toBe(initial);
      expect((await apply(32 * mib))?.status).toBe('configured-only');
      await driver.start(name);
      await verify(32 * mib);
      expect((await apply(64 * mib))?.status).toBe('enforced');
      await verify(64 * mib);
      await driver.restart(name);
      await verify(64 * mib);
      if (memorySwap === 128 * mib) {
        const before = inspect();
        // Keep real membership and limits but substitute a pidfd for an exited,
        // unreaped child. procfs still exposes the zombie until waitpid.
        const postRead = '            live = live_pair(ident,observed[1])';
        const zombie = fault(
          postRead,
          `            child=os.fork()
            if not child: os._exit(0)
            os.waitid(os.P_PID,child,os.WEXITED|os.WNOWAIT)
            original=os.pidfd_open
            opened=[]
            def zombie_handle(pid):
                __hit__(); fd=original(child)
                opened.append(fd)
                return fd
            os.pidfd_open=zombie_handle
            try:
    ${postRead}
            finally:
                os.waitpid(child,0)
                if not opened: os._exit(94)`,
        );
        const uncertain = { status: 'failed', error: 'Docker memory update indeterminate' };
        expect(await apply(64 * mib, zombie)).toEqual(uncertain);
        // Discover read occurrences on both paths, including repeated probes.
        const traceDir = await mkdtemp('/run/probes-');
        try {
          const log = traceDir + '/reads';
          async function replay(index: number, restricted: boolean) {
            await writeFile(log, '');
            const entry = 'engine = inspect_engine()';
            const trace = `reads=[]
def trace(frame,event,arg):
    if event!='call' or frame.f_globals is not globals(): return
    fn=frame.f_code.co_name
    if fn=='exchange' and frame.f_locals.get('method')!=b'GET':
        return
    if fn not in ('exchange','read_at','controller','folder','mount','hierarchy','alive','member','check_daemon','proc_snapshot'): return
    phase='post' if dispatched else 'locked' if globals().get('locked_name') else 'initial'
    reads.append(fn)
    with open('${log}','a') as out: print(phase,fn,file=out)
    if len(reads)==${String(index)}:
        ${index ? '__hit__()' : 'pass'}
        if fn=='read_at': raise ProcessLookupError()
        raise FileNotFoundError()
sys.settrace(trace)
${entry}`;
            // Raising from a trace function disables tracing, so count POSTs separately.
            const result = await apply(64 * mib, (req) =>
              exec({
                ...req,
                args: inject(
                  req,
                  'read boundary ' + String(index) + ' restricted=' + String(restricted),
                  (a) => {
                    const counted = a.replace(entry, trace).replace(
                      '        dispatched = True',
                      `        with open('${log}','a') as out: ${!index && !restricted ? '__hit__(); ' : ''}print('POST',file=out)
        dispatched = True`,
                    );
                    return restricted
                      ? counted.replace(
                          controllerRead,
                          `        if key=='memory.swap.max': ${index ? '' : '__hit__(); '}raise FileNotFoundError()\n` +
                            controllerRead,
                        )
                      : counted;
                  },
                ),
              }),
            );
            return { result, rows: (await readFile(log, 'utf8')).trim().split('\n') };
          }
          for (const restricted of [false, true]) {
            const baseline = await replay(0, restricted);
            expect(baseline.result?.status).toBe(restricted ? 'unsupported' : 'enforced');
            const reads = baseline.rows.filter((row) => row !== 'POST');
            expect(baseline.rows.filter((r) => r === 'POST')).toHaveLength(restricted ? 0 : 1);
            expect(reads).toContain('initial exchange');
            expect(reads).toContain('locked exchange');
            if (!restricted) expect(reads).toContain('post hierarchy');
            for (const [i, row] of reads.entries()) {
              const { result, rows } = await replay(i + 1, restricted);
              expect(rows.filter((r) => r !== 'POST')[i]).toBe(row);
              const after = row.startsWith('post ');
              expect(rows.filter((r) => r === 'POST')).toHaveLength(after ? 1 : 0);
              expect(result, row + ' ' + String(i)).toEqual(after ? uncertain : notApplied);
            }
          }
        } finally {
          await rm(traceDir, { recursive: true, force: true });
        }
        const delegation =
          "            if b'memory' not in read_at(leaf,'cgroup.subtree_control').split():";
        expect(
          (
            await apply(
              64 * mib,
              postGuard(
                fault(delegation, '            __hit__(); return None,None\n' + delegation),
              ),
            )
          )?.status,
        ).toBe('unsupported');
        // With both controls present only the failed final inspect prevents POST.
        const finalInspect = '        current = version(selected)';
        const lateFailure = fault(
          finalInspect,
          "        __hit__(); raise OSError(5,'final inspect')",
        );
        expect(await apply(48 * mib, postGuard(lateFailure))).toEqual(notApplied);
        // Even a validated parent restriction is provisional until full-ID
        // inspection succeeds. A 404 alone does not establish replacement.
        for (const confirmed of [false, true]) {
          const vanished = fault(
            finalInspect,
            `        require(restriction is True)
        if ${confirmed ? 'True' : 'False'}:
            globals()['inventory']=lambda name: {}
        __hit__(); raise HttpError(404)`,
          );
          const result = await apply(
            48 * mib,
            postGuard((req) =>
              vanished({
                ...req,
                args: inject(req, 'missing swap', (a) =>
                  a.replace(
                    controllerRead,
                    "        if key=='memory.swap.max': __hit__(); raise FileNotFoundError()\n" +
                      controllerRead,
                  ),
                ),
              }),
            ),
          );
          if (confirmed) expect(result?.status).toBe('conflict');
          else expect(result).toEqual(notApplied);
        }
        const info = "            info = exchange(client,stream,b'/v1.47/info')";
        expect(
          await apply(
            48 * mib,
            postGuard(fault(info, '            __hit__(); raise ConnectionResetError()')),
          ),
        ).toEqual(notApplied);
        // A stale Engine record alone cannot make a missing leaf control a restriction.
        const absentLeaf = '        if not parent: __hit__(); raise FileNotFoundError()';
        expect((await apply(48 * mib, controllerFault(absentLeaf)))?.status).toBe('unsupported');
        for (const change of [
          "globals()['alive']=lambda *args: False",
          "globals()['proc_snapshot']=lambda proc: None",
          'os.dup2(directory,leaf)',
        ]) {
          const gone = controllerFault('        if not parent: ' + change + '\n' + absentLeaf);
          expect(await apply(48 * mib, gone)).toEqual(notApplied);
        }
        // Make later Engine reads unavailable too. A lost daemon must not
        // be confused with a missing controller on a stable parent.
        const namespaceCheck = "    for process in ('1',str(peer[0])):";
        const lostDaemon = fault(
          namespaceCheck,
          `    def unavailable(*args):
        raise ConnectionRefusedError()
    globals()['read_engine']=unavailable
    __hit__(); raise FileNotFoundError('daemon namespace')
${namespaceCheck}`,
        );
        expect(await apply(48 * mib, postGuard(lostDaemon))).toEqual(notApplied);
        const lostDuringRead = controllerFault(`        if parent:
            def unavailable(*args):
                raise ConnectionRefusedError()
            globals()['read_engine']=unavailable
            __hit__(); os.close(peer[1])
            raise FileNotFoundError()`);
        expect(await apply(48 * mib, lostDuringRead)).toEqual(notApplied);
        const state = "\n    status = state['Status']";
        for (const after of [false, true]) {
          const restarting = fault(
            state,
            '\n    if ' +
              (after ? 'dispatched' : 'locked_name and not dispatched') +
              ": __hit__(); state.update(Status='restarting',Restarting=True,Running=True,Pid=0)" +
              state,
          );
          const result = await apply(64 * mib, after ? restarting : postGuard(restarting));
          if (after)
            expect(result).toEqual({
              status: 'failed',
              error: 'Docker memory update indeterminate',
            });
          else expect(result?.status).toBe('conflict');
        }
        expect(await apply(48 * mib, parentIO)).toEqual(notApplied);
        const leafIO = controllerFault(
          "        if not parent: __hit__(); raise OSError(5,'leaf read')",
        );
        expect(await apply(48 * mib, leafIO)).toEqual(notApplied);
        // A known missing control settles support even when the next read would fail.
        for (const missing of ['memory.max', 'memory.swap.max']) {
          const restricted = controllerFault(
            "        if parent and key=='" +
              missing +
              "': __hit__(); raise FileNotFoundError()\n" +
              "        if not parent or key=='memory.swap.max': raise OSError(5,'later read')",
          );
          expect((await apply(48 * mib, restricted))?.status).toBe('unsupported');
        }
        for (const file of ['memory.max', 'memory.swap.max']) {
          const mismatch = fault(
            controllerRead,
            controllerRead +
              "\n        if dispatched and key=='" +
              file +
              "': __hit__(); raw=b'1\\n'",
          );
          expect(await apply(64 * mib, mismatch)).toEqual({
            status: 'failed',
            error: 'Docker memory pair stored but live limits disagree',
          });
          await verify(64 * mib);
        }
        expect(
          (
            await apply(
              48 * mib,
              fault(
                '    if current!=prior:',
                '    __hit__(); current=(prior[0],(0,0))\n    if current!=prior:',
              ),
            )
          )?.status,
        ).toBe('conflict');
        expect(inspect()).toBe(before);
        for (const [injection, status] of [
          ['live = (None,None)', 'configured-only'],
          ['live = (None,"max")', 'failed'],
          ['live = ("1",None)', 'failed'],
          ['stored = (0,0)', 'failed'],
          ['ack = False', 'failed'],
          ['stable = False', 'failed'],
        ] as const) {
          const anchor = '    return classify(';
          expect(
            (await apply(48 * mib, fault(anchor, '    __hit__(); ' + injection + '\n' + anchor)))
              ?.status,
          ).toBe(status);
        }
        // Lose the acknowledgement after the actual paired write. Verification
        // still runs but agreement cannot turn this into a successful result.
        const anchor = "        ack = response['Warnings']";
        const lost = fault(anchor, '        __hit__(); raise OSError()\n' + anchor);
        const trace = await mkdtemp('/run/paired-');
        try {
          // Record actual HTTP mutations and successful post-dispatch reads,
          // including any repeats across separate interpreter invocations.
          const traced: Exec = (req) =>
            lost({
              ...req,
              args: inject(req, 'write trace', (a) =>
                a
                  .replace(
                    '        dispatched = True',
                    `        __hit__(); open('${trace}/log','a').write('write\\n')
        dispatched = True`,
                  )
                  .replace(
                    '        return raw[:-1]',
                    `        if dispatched:
            open('${trace}/log','a').write(key+'\\n')
        return raw[:-1]`,
                  )
                  .replace(
                    '    return (status,pid,stamp,parent,runtime),stored',
                    `    if dispatched:
        open('${trace}/log','a').write('config\\n')
    return (status,pid,stamp,parent,runtime),stored`,
                  ),
              ),
            });
          expect(await apply(40 * mib, traced)).toEqual({
            status: 'failed',
            error: 'Docker memory update indeterminate despite matching stored limits',
          });
          expect(await readFile(trace + '/log', 'utf8')).toBe(
            'write\nconfig\nmemory.max\nmemory.swap.max\nconfig\n',
          );
        } finally {
          await rm(trace, { recursive: true, force: true });
        }
        await verify(40 * mib);
        // Substitute only the update response, leaving the real POST and both readbacks intact.
        const send = "    if path==b'/version':";
        const body = JSON.stringify({ message: 'Engine detail', other: 'private detail' });
        const wire = `HTTP/1.1 500 Error\r\nContent-Type: application/json\r\nContent-Length: ${String(body.length)}\r\n\r\n${body}`;
        const rejected = fault(
          send,
          `    if method==b'POST':
        import io
        __hit__(); stream = io.BytesIO(b${JSON.stringify(wire)})
${send}`,
        );
        const failure = await apply(40 * mib, rejected);
        expect(Object.getOwnPropertyDescriptor(failure, 'providerDiagnostic')).toMatchObject({
          value: 'Engine detail',
          enumerable: false,
        });
        expect(failure).toEqual({
          status: 'failed',
          error: 'Docker memory update indeterminate despite matching stored limits',
        });
        const warning = fault(
          anchor,
          "        __hit__(); response['Warnings']=['private detail']\n" + anchor,
        );
        expect(await apply(48 * mib, warning)).toEqual({
          status: 'failed',
          error: 'Docker memory update indeterminate despite matching stored limits',
        });
        expect(
          (
            await apply(
              40 * mib,
              fault(
                controllerRead,
                '        if dispatched: __hit__(); raise OSError()\n' + controllerRead,
              ),
            )
          )?.status,
        ).toBe('configured-only');
        const post = '        final = version(selected)';
        expect(
          (
            await apply(
              48 * mib,
              fault(post, post + "\n        __hit__(); final=(('running',1,'changed'),stored)"),
            )
          )?.status,
        ).toBe('failed');
        // A final read that invalidates storage cannot support the matching
        // diagnostic, even when the first inspect agreed.
        const invalidated: Exec = (req) =>
          lost({
            ...req,
            args: inject(req, 'stored pair', (a) =>
              a.replace(post, post + '\n        __hit__(); final=(final[0],(0,0))'),
            ),
          });
        expect(await apply(48 * mib, invalidated)).toMatchObject({
          status: 'failed',
          error: 'Docker memory update indeterminate',
        });
        // Pause at the exact boundary where the selected run or publication can change.
        for (const phase of ['exit', 'pre', 'post', 'replace', 'vanish', 'alias']) {
          const dir = await mkdtemp('/run/change-');
          try {
            const line =
              phase === 'exit'
                ? '        current = version(selected)'
                : phase === 'vanish' || phase === 'alias'
                  ? '        prior = version(selected)'
                  : phase === 'replace'
                    ? '    with locked(name):\n        return change'
                    : phase === 'pre'
                      ? '            existing = live_pair'
                      : '        observed,stored = version(selected)';
            const indent = line.slice(0, line.length - line.trimStart().length);
            const barrier =
              indent +
              "__hit__(); open('" +
              dir +
              "/ready','w').close()\n" +
              indent +
              "while not os.path.exists('" +
              dir +
              "/go'): time.sleep(0.01)\n";
            // Remove swap evidence only on the parent. The leaf remains intact.
            const delayedBase = fault(line, barrier + line);
            const delayed: Exec =
              phase === 'exit'
                ? (req) =>
                    delayedBase({
                      ...req,
                      args: inject(req, 'parent delegation', (a) =>
                        a.replace(
                          delegation,
                          '            __hit__(); pair=pair[0],None\n' + delegation,
                        ),
                      ),
                    })
                : delayedBase;
            const traced: Exec = (req) =>
              delayed({
                ...req,
                args: inject(req, 'post proof', (a) =>
                  a
                    .replace(
                      'def live_pair(ident,pid):',
                      "def live_pair(ident,pid):\n    if dispatched: open('" +
                        dir +
                        "/pid','w').write(str(pid))",
                    )
                    .replace(anchor, '        __hit__(); raise OSError()\n' + anchor),
                ),
              });
            const opt = (await driver.get(name))?.instanceId;
            if (!opt) throw Error('Missing publication');
            const result = apply(
              40 * mib,
              phase === 'post' ? traced : postGuard(delayed),
              memorySwap,
              opt,
            );
            for (let i = 0; i < 500; i++) {
              try {
                await access(dir + '/ready');
                break;
              } catch {
                await delay(10);
              }
            }
            await access(dir + '/ready');
            const cli = (...args: string[]) =>
              execFileSync('docker', ['--host', 'unix://' + socket, ...args]);
            if (phase === 'exit') cli('stop', 'cp.memory.workspace');
            else if (phase === 'replace' || phase === 'vanish' || phase === 'alias') {
              // A cooperating writer can replace the target between the initial
              // snapshot and lock acquisition, even with the same swap choice.
              await driver.forceRemove(name);
              await driver.launch(image, name);
              if (phase === 'alias') {
                const foreign = cli('create', '--name', opt, '--label', 'fixture=foreign', image)
                  .toString()
                  .trim();
                expect(cli('inspect', '--format', '{{.Id}}', opt).toString().trim()).toBe(foreign);
              }
            } else
              execFileSync('docker', [
                '--host',
                'unix://' + socket,
                'restart',
                'cp.memory.workspace',
              ]);
            await writeFile(dir + '/go', '');
            const receipt = await result;
            if (phase === 'alias') cli('rm', opt);
            if (phase === 'exit') {
              expect(receipt?.status).toBe('conflict');
              expect(inspect().split(' ')[2]).toBe('0');
              await driver.start(name);
            } else expect(receipt?.status).toBe(phase === 'post' ? 'failed' : 'conflict');
            if (phase === 'post')
              expect(await readFile(dir + '/pid', 'utf8')).toBe(inspect().split(' ')[2]);
          } finally {
            await rm(dir, { recursive: true, force: true });
          }
        }
        expect(inspect().split(' ').slice(0, 2)).toEqual(['0', '0']);
        expect((await apply(40 * mib))?.status).toBe('enforced');
        await driver.pause(name);
        expect((await apply(32 * mib))?.status).toBe('configured-only');
      }
    } finally {
      const pod = await driver.get(name);
      if (pod?.instanceId) await driver.forceRemove(name, { expectedInstanceId: pod.instanceId });
    }
  },
);
