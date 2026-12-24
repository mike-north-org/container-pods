/**
 * Paired Engine and kernel observations on both hosted stores.
 * @see https://docs.kernel.org/admin-guide/cgroup-v2.html
 * @see https://docs.docker.com/engine/containers/resource_constraints/
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 */
import { execFileSync } from 'node:child_process';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { dockerApply } from '../../src/docker/memory.js';
import { dockerLifecycle } from '../../src/docker/lifecycle.js';
import { createLocalExec, type Exec } from '../../src/exec.js';
import { parseApplyRequest } from '../../src/settings.js';

const mib = 1024 ** 2;
it.skipIf(process.platform !== 'linux').each([128 * mib, 64 * mib, 'unlimited' as const])(
  'verifies memory with combined limit %s',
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
    async function apply(size: number, run: Exec = exec, swap: number | 'unlimited' = memorySwap) {
      const request = parseApplyRequest({ memoryMax: { action: 'set', value: size } });
      if (!request.ok) throw Error(request.error);
      return (await dockerApply({ ...config, exec: run, memorySwap: swap })(name, request.value))
        .memoryMax;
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
        const args = req.args?.map((a) => a.replace(anchor, replace)) ?? [];
        if (!args.some((a) => a.includes(replace))) throw Error('Missing fault point');
        return exec({ ...req, args });
      };
    }
    try {
      await driver.create(image, name);
      const initial = inspect();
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
        expect(
          (
            await apply(
              48 * mib,
              fault('    if current!=prior:', '    current=(run,(0,0))\n    if current!=prior:'),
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
            (await apply(48 * mib, fault(anchor, '    ' + injection + '\n' + anchor)))?.status,
          ).toBe(status);
        }
        // Lose the acknowledgement after the actual paired write. Verification
        // still runs but agreement cannot turn this into a successful result.
        const anchor = "        ack = response['Warnings']";
        const lost = fault(anchor, '        raise OSError()\n' + anchor);
        const trace = await mkdtemp('/run/paired-');
        try {
          // Record actual HTTP mutations and successful post-dispatch reads,
          // including any repeats across separate interpreter invocations.
          const traced: Exec = (req) =>
            lost({
              ...req,
              args: req.args?.map((a) =>
                a
                  .replace(
                    '        dispatched = True',
                    `        open('${trace}/log','a').write('write\\n')
        dispatched = True`,
                  )
                  .replace(
                    '        return raw[:-1]',
                    `        if dispatched:
            open('${trace}/log','a').write(key+'\\n')
        return raw[:-1]`,
                  )
                  .replace(
                    '    return (status,pid,stamp),stored',
                    `    if dispatched:
        open('${trace}/log','a').write('config\\n')
    return (status,pid,stamp),stored`,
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
        const warning = fault(anchor, "        response['Warnings']=['private detail']\n" + anchor);
        expect(await apply(48 * mib, warning)).toEqual({
          status: 'failed',
          error: 'Docker memory update indeterminate despite matching stored limits',
        });
        const read = '            live = live_pair(ident,run[1])';
        expect(
          (await apply(40 * mib, fault(read, '            raise OSError()\n' + read)))?.status,
        ).toBe('configured-only');
        const post = '        final = version(selected)';
        expect(
          (
            await apply(
              48 * mib,
              fault(post, post + "\n        final=(('running',1,'changed'),stored)"),
            )
          )?.status,
        ).toBe('failed');
        await driver.pause(name);
        expect((await apply(32 * mib))?.status).toBe('configured-only');
      }
    } finally {
      const pod = await driver.get(name);
      if (pod?.instanceId) await driver.forceRemove(name, { expectedInstanceId: pod.instanceId });
    }
  },
);
