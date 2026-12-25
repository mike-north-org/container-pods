/** Stopped template publication against the packaged driver on both hosted stores.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 * @see https://docs.docker.com/engine/storage/bind-mounts/
 * @see https://containers.dev/implementors/json_reference/
 */
import { readbackChange, readbackFaults } from '../support/docker-readback.js';
import { inject, frameOf } from '../support/docker-injection.js';
import { execFileSync } from 'node:child_process';
import { readFile, mkdtemp, rm, rename, mkdir, writeFile } from 'node:fs/promises';
import { it, expect } from 'vitest';
import {
  createDockerDriver,
  createLocalExec,
  parseDockerTemplate,
  isApplyResultForRequest,
  type DockerDriverOptions,
} from 'container-pods';

it.skipIf(process.platform !== 'linux')(
  'publishes one fenced stopped template with a verified memory pair and stable nonrecursive bind',
  { timeout: 90000 },
  async () => {
    const {
      DOCKER_TEST_SOCKET: socket,
      DOCKER_TEST_PYTHON: python,
      DOCKER_TEST_IMAGE: image,
      DOCKER_TEST_ID: daemonId,
    } = process.env;
    if (process.env.GITHUB_ACTIONS !== 'true' || !socket || !python || !image || !daemonId)
      throw Error('Hosted Engine required');
    const base = await mkdtemp('/run/pod-private/templates-'),
      source = base + '/source',
      target = '/data';
    await mkdir(source);
    await mkdir(source + '/nested');
    // Count HTTP writes independently of helper dispatches and later observations.
    const trace = base + '/requests';
    await writeFile(trace, '');
    const events: string[] = [];
    const exec = createLocalExec();
    const config: DockerDriverOptions = {
      socket,
      python,
      daemonId,
      namespace: 'templates',
      stateDirectory: '/run/pod-private/state',
      dockerd: '/opt/pod-engine/usr/bin/dockerd',
      timeoutMs: 15000,
      command: ['/fixture', 'exit'],
      stopSignal: 'USR1',
      timeoutSeconds: 5,
      cgroupParent: 'system.slice',
      memorySwap: 134217728,
      exec: (req) => {
        const frame = JSON.parse(
          Buffer.from(req.stdin ?? '')
            .subarray(4)
            .toString(),
        ) as { action: string };
        events.push(frame.action);
        const anchor = '    global dispatched';
        return exec({
          ...req,
          args: inject(req, 'request trace', (arg) =>
            arg.replace(
              anchor,
              anchor +
                '\n    __hit__()\n    if method!=b"GET":\n        with open(' +
                JSON.stringify(trace) +
                ',"a") as out: print(json.dumps([method.decode(),path.decode(),json.loads(payload) if payload else None]),file=out)',
            ),
          ),
        });
      },
      authorize: () => {
        events.push('grant');
        return { exclusive: true, local: true, quiescent: true };
      },
      authorizeBinds: () => [{ source, target, readonly: true }],
      canStart: () => false,
      canStartIdentity: ({ instanceId }) => {
        events.push(instanceId ?? 'name');
        return true;
      },
    };
    const driver = createDockerDriver(config),
      name = 'workspace';
    const fields = {
      image,
      containerEnv: { EMPTY: '', MULTI: 'a\nb' },
      containerUser: '0',
      init: true,
      mounts: [`type=bind,source=${source},target=/data,bind-recursive=disabled,readonly`],
      postStartCommand: 'exit 1',
      customizations: {
        'container-pods': { settings: { memoryMax: { action: 'set', value: 67108864 } } },
      },
    };
    const parsed = parseDockerTemplate(JSON.stringify(fields));
    if (!parsed.ok || !parsed.value.settings) throw Error('Invalid fixture');
    const cli = (...args: string[]) =>
      execFileSync('docker', ['--host', 'unix://' + socket, ...args], { encoding: 'utf8' });
    let mounted = false;
    try {
      for (const bad of [
        { forwardPorts: [80] },
        { appPort: 80 },
        { mounts: ['type=bind,source=/a,target=/b'] },
      ])
        expect(parseDockerTemplate(JSON.stringify({ ...fields, ...bad })).ok).toBe(false);
      const bad = parseDockerTemplate(
        JSON.stringify({
          ...fields,
          customizations: { 'container-pods': { settings: { nice: { action: 'clear' } } } },
        }),
      );
      if (!bad.ok) throw Error(bad.error);
      await expect(driver.createTemplate(bad.value, name)).rejects.toMatchObject({
        outcome: 'not-applied',
      });
      expect(events).toEqual([]);
      // A matching caller grant cannot override host protection or image aliases.
      for (const [src, dst] of [
        ['/var/lib/pod-engine', target],
        [source, '/alias'],
        [source, '/alias/nested'],
      ] as const) {
        const unsafe = parseDockerTemplate(
          JSON.stringify({
            ...fields,
            mounts: [`type=bind,source=${src},target=${dst},bind-recursive=disabled,readonly`],
          }),
        );
        if (!unsafe.ok) throw Error(unsafe.error);
        const restricted = createDockerDriver({
          ...config,
          authorizeBinds: () => [{ source: src, target: dst, readonly: true }],
        });
        await expect(restricted.createTemplate(unsafe.value, name)).rejects.toMatchObject({
          outcome: 'not-applied',
        });
      }
      // A directory flag cannot certify a whiteout. For malformed and deleting
      // markers retain the original /data evidence so absence alone cannot pass.
      for (const [mode, edit] of [
        ['directory whiteout', "name='/.wh.data'"],
        ['malformed whiteout', "member.type=tarfile.REGTYPE; member.size=0; name='/.wh.'"],
        ['deleted directory', "member.type=tarfile.REGTYPE; member.size=0; name='/.wh.data'"],
      ] as const) {
        const dst = mode === 'directory whiteout' ? '/.wh.data' : target;
        const candidate = parseDockerTemplate(
          JSON.stringify({
            ...fields,
            mounts: [`type=bind,source=${source},target=${dst},bind-recursive=disabled,readonly`],
          }),
        );
        if (!candidate.ok) throw Error(candidate.error);
        const altered = createDockerDriver({
          ...config,
          authorizeBinds: () => [{ source, target: dst, readonly: true }],
          exec: (req) =>
            config.exec({
              ...req,
              args: inject(req, mode, (arg) =>
                arg.replace(
                  '            parent,base=os.path.split(name)',
                  `            if name=='${mode === 'directory whiteout' ? '/data' : '/fixture'}': __hit__(); ${edit}
            parent,base=os.path.split(name)`,
                ),
              ),
            }),
        });
        await expect(altered.createTemplate(candidate.value, name)).rejects.toMatchObject({
          outcome: 'not-applied',
        });
      }
      const second = createDockerDriver({
        ...config,
        exec: (req) =>
          config.exec({
            ...req,
            args:
              frameOf(req).action === 'lifecycle'
                ? inject(req, 'locked archive refusal', (arg) =>
                    arg.replace(
                      "    data=read_engine(b'/v1.47/images/",
                      "    __hit__(); raise ValueError()\n    data=read_engine(b'/v1.47/images/",
                    ),
                  )
                : req.args,
          }),
      });
      await expect(second.createTemplate(parsed.value, name)).rejects.toMatchObject({
        outcome: 'not-applied',
      });
      expect(events).toContain('lifecycle');
      // Substitute a different root on the pinned process without changing its namespace.
      function differentRoot() {
        return createDockerDriver({
          ...config,
          exec: (req) =>
            config.exec({
              ...req,
              args:
                frameOf(req).action === 'identity'
                  ? req.args
                  : inject(req, 'different root', (arg) =>
                      arg.replace(
                        "os.open('root',directory_flags",
                        "__hit__() or os.open('root/run',directory_flags",
                      ),
                    ),
            }),
        });
      }
      await expect(differentRoot().createTemplate(parsed.value, name)).rejects.toMatchObject({
        outcome: 'not-applied',
      });
      events.length = 0;
      execFileSync('mount', ['-t', 'tmpfs', 'tmpfs', source + '/nested']);
      mounted = true;
      await writeFile(source + '/nested/hidden', 'private');
      let granted = true;
      const revoked = createDockerDriver({
        ...config,
        authorizeBinds: () => {
          if (!granted) return [];
          granted = false;
          return [{ source, target, readonly: true }];
        },
      });
      await expect(revoked.createTemplate(parsed.value, name)).rejects.toMatchObject({
        outcome: 'not-applied',
      });
      expect(events).toContain('image-budget');
      expect(events).not.toContain('lifecycle');
      expect(await driver.get(name)).toBeUndefined();
      expect(await readFile(trace, 'utf8')).toBe('');
      events.length = 0;
      const result = await driver.createTemplate(parsed.value, name, {
        metadata: { token: 'unique' },
      });
      expect(events).toEqual(['grant', 'name', 'grant', 'image-budget', 'grant', 'lifecycle']);
      const writes = (await readFile(trace, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as unknown);
      expect(writes).toMatchObject([
        [
          'POST',
          '/v1.47/containers/create?name=cp.templates.workspace',
          {
            Image: image,
            Healthcheck: { Test: ['NONE'] },
            Labels: { 'org.container-pods.metadata': '{"token":"unique"}' },
            Env: ['EMPTY=', 'MULTI=a\nb'],
            StopSignal: 'SIGTERM',
            Entrypoint: [''],
            HostConfig: { CgroupnsMode: 'private', Memory: 67108864, MemorySwap: 134217728 },
          },
        ],
      ]);
      expect(result.settings.memoryMax?.status).toBe('configured-only');
      expect(isApplyResultForRequest(result.settings, parsed.value.settings)).toBe(true);
      const id = result.instanceId;
      expect(await driver.get(name)).toMatchObject({
        instanceId: id,
        metadata: { token: 'unique' },
      });
      const inspected = JSON.parse(cli('inspect', id)) as unknown;
      expect(inspected).toMatchObject([
        {
          State: { Status: 'created', Pid: 0 },
          Config: { User: '0', StopSignal: 'SIGTERM', Healthcheck: { Test: ['NONE'] } },
          HostConfig: {
            Memory: 67108864,
            MemorySwap: 134217728,
            Init: true,
            CgroupnsMode: 'private',
            Mounts: [
              {
                Type: 'bind',
                Source: source,
                Target: target,
                ReadOnly: true,
                BindOptions: { NonRecursive: true },
              },
            ],
          },
        },
      ]);
      expect(cli('inspect', '--format', '{{json .Config.Env}}', id)).toContain('EMPTY=');
      const denied = createDockerDriver({ ...config, authorizeBinds: () => [] });
      await expect(denied.start(name)).rejects.toMatchObject({ outcome: 'not-applied' });
      await expect(differentRoot().start(name)).rejects.toMatchObject({ outcome: 'not-applied' });
      await driver.start(name);
      expect(
        cli('exec', id, '/bin/sh', '-c', 'test ! -e /data/nested/hidden && echo isolated'),
      ).toBe('isolated\n');
      await driver.forceStop(name);
      // A stopped writable layer can differ from its image. Simulate a symlink
      // in the exported directory evidence without changing Engine configuration.
      const changed = createDockerDriver({
        ...config,
        exec: (req) =>
          config.exec({
            ...req,
            args:
              frameOf(req).action === 'identity'
                ? req.args
                : inject(req, 'destination alias', (arg) =>
                    arg.replace(
                      'verify_directories(snapshot,targets)',
                      "__hit__(); verify_directories(snapshot,['/alias'])",
                    ),
                  ),
          }),
      });
      await expect(changed.start(name)).rejects.toMatchObject({ outcome: 'not-applied' });
      await driver.remove(name);
      // Each substitution executes after the actual create and full-ID inspect.
      for (const [nameOfFault, statement] of Object.entries(readbackFaults)) {
        const altered = createDockerDriver({
          ...config,
          exec: (req) =>
            exec({
              ...req,
              args:
                frameOf(req).action === 'lifecycle'
                  ? inject(req, nameOfFault, readbackChange(statement))
                  : req.args,
            }),
        });
        await expect(
          altered.createTemplate(parsed.value, name, { metadata: { token: 'recover' } }),
        ).rejects.toMatchObject({ outcome: 'indeterminate' });
        expect(await driver.get(name)).toMatchObject({ metadata: { token: 'recover' } });
        if (nameOfFault !== 'memory') await driver.remove(name);
      }
      await rename(source, base + '/old');
      await mkdir(source);
      await expect(driver.start(name)).rejects.toMatchObject({ outcome: 'not-applied' });
    } finally {
      try {
        if (await driver.get(name)) await driver.forceRemove(name);
      } finally {
        if (mounted)
          execFileSync('umount', [
            (await import('node:fs')).existsSync(base + '/old')
              ? base + '/old/nested'
              : source + '/nested',
          ]);
        await rm(base, { recursive: true, force: true });
      }
    }
  },
);
