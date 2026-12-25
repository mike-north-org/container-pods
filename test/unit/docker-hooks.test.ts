/** @see https://github.com/devcontainers/cli/blob/v0.93.0/src/spec-common/injectHeadless.ts */
import { it, expect } from 'vitest';
import { dockerHooks, mergePath, stages } from '../../src/docker/hooks.js';
import { parseDockerTemplate } from '../../src/docker/template.js';

it('inserts at the first matching cursor and filters only missing sbin components', () => {
  expect(mergePath('/a:/b:/a', '/a:/c:/sbin:/sbin2:/b:/d', false)).toBe('/a:/c:/sbin2:/b:/d:/a');
  expect(mergePath('/a', '/sbin:/a', true)).toBe('/sbin:/a');
});
it('waits for named peers, continues on interrupt and stops after failure', async () => {
  const plan = parseDockerTemplate(
    JSON.stringify({
      image: 'example:latest',
      postAttachCommand: 'never',
      postStartCommand: { one: ['literal', '$HOME'], two: 'exit 2' },
      onCreateCommand: 'exit 130',
    }),
  );
  if (!plan.ok) throw Error('fixture');
  const calls: string[][] = [];
  const results = await stages(plan.value, async (argv) => {
    calls.push([...argv]);
    await Promise.resolve();
    return argv[0] === 'literal' ? 0 : argv[2] === 'exit 130' ? 130 : 2;
  });
  expect(calls).toEqual([
    ['/bin/sh', '-c', 'exit 130'],
    ['literal', '$HOME'],
    ['/bin/sh', '-c', 'exit 2'],
  ]);
  expect(results).toEqual([
    { hook: 'onCreateCommand', exitCode: 130 },
    { hook: 'postStartCommand', member: 'one', exitCode: 0 },
    { hook: 'postStartCommand', member: 'two', exitCode: 2 },
  ]);
});
it('pins every credential check, probe and command to one run with separate grants', async () => {
  const id = 'a'.repeat(64),
    run = { instanceId: id, initPid: 5, startedAt: '2025-01-01T00:00:00Z' };
  const calls: { action: string; argv?: string[]; env: string[]; user: string }[] = [];
  let grants = 0;
  const parsed = parseDockerTemplate(
    JSON.stringify({
      image: 'example:latest',
      remoteEnv: { A: 'explicit' },
      postStartCommand: ['literal', 'a b'],
      postAttachCommand: 'never',
    }),
  );
  if (!parsed.ok) throw Error('fixture');
  const execute = dockerHooks({
    namespace: 'test',
    daemonId: 'fixture',
    stateDirectory: '/state',
    dockerd: '/dockerd',
    socket: '/socket',
    python: '/python',
    timeoutMs: 30000,
    authorize: () => ({ local: true, exclusive: true, quiescent: ++grants < 5 }),
    exec: (req) => {
      const frame = JSON.parse(
        Buffer.from(req.stdin ?? '')
          .subarray(4)
          .toString(),
      ) as (typeof calls)[number];
      calls.push(frame);
      const marker = frame.argv?.[2]?.split(' ')[2]?.slice(0, -1) ?? '';
      const output =
        [
          '',
          'dev:x:42:42::/home/dev:/bin/sh',
          'Uid:\t42\t42',
          marker + 'PATH=/bin\0PWD=/bad\0A=probe\0' + marker,
        ][calls.length - 1] ?? '';
      const result =
        frame.action === 'run'
          ? { ...run, user: 'dev', env: ['PATH=/sbin:/custom:/bin'] }
          : {
              ...run,
              execId: 'c'.repeat(64),
              pid: 6,
              phase: 'exited',
              exitCode: 0,
              stdout: Buffer.from(output).toString('base64'),
              stderr: '',
            };
      const bytes = Buffer.from(JSON.stringify({ protocol: 1, result }));
      const head = Buffer.alloc(4);
      head.writeUInt32BE(bytes.length);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '',
        stderr: '',
        stdoutBytes: Buffer.concat([head, bytes]),
      });
    },
  });
  expect(await execute(parsed.value, 'pod', id)).toEqual([
    { hook: 'postStartCommand', exitCode: 0 },
    { hook: 'postAttachCommand', exitCode: null, outcome: 'not-applied' },
  ]);
  expect(grants).toBe(5);
  expect(calls).toHaveLength(5);
  for (const call of calls.slice(1))
    expect(call).toMatchObject({ expected: id, initPid: 5, startedAt: run.startedAt, user: 'dev' });
  expect(calls[3]).toMatchObject({ tty: false, env: [], timeoutMs: 10000 });
  expect(calls[4]).toMatchObject({
    tty: true,
    cwd: '/home/dev',
    argv: ['literal', 'a b'],
    env: ['PATH=/custom:/bin', 'A=explicit'],
  });
});

it('ignores inherited lifecycle properties even beside a declared command', async () => {
  const parsed = parseDockerTemplate(
    JSON.stringify({ image: 'example:latest', postStartCommand: 'declared' }),
  );
  if (!parsed.ok) throw Error('fixture');
  const hooks = Object.assign(
    Object.create({ onCreateCommand: 'inherited' }) as typeof parsed.value.hooks,
    parsed.value.hooks,
  );
  expect(await stages({ ...parsed.value, hooks }, () => Promise.resolve(0))).toEqual([
    { hook: 'postStartCommand', exitCode: 0 },
  ]);
});
