/** @see https://github.com/devcontainers/cli/blob/v0.93.0/src/spec-common/injectHeadless.ts */
import { it, expect, vi } from 'vitest';
import { dockerHooks, mergePath, stages } from '../../src/docker/hooks.js';
import { parseDockerTemplate } from '../../src/docker/template.js';

import { spawnSync } from 'node:child_process';
import { attachmentSource } from '../../src/docker/attachment-source.js';
import { DockerUncertainExecError } from '../../src/docker/admission.js';
import { withProviderDiagnostic } from '../../src/mutation-error.js';

// A valid UUID can end with the first byte of the router diagnostic.
vi.mock('node:crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:crypto')>()),
  randomUUID: () => '01234567-89ab-4cde-8123-0123456789ae',
}));

/** Pass literal guest bytes through the production multiplexed stream decoder. */
function accepted(payload: string) {
  return (
    spawnSync(
      'python3',
      [
        '-I',
        '-S',
        '-c',
        attachmentSource +
          `
import io, sys, struct
LIMIT=4194304
def require(value):
    if not value: raise ValueError()
data=sys.stdin.buffer.read()
drain(io.BytesIO(struct.pack('>II',1<<24,len(data))+data),False,[bytearray(),bytearray()])
`,
      ],
      { input: payload },
    ).status === 0
  );
}

it('keeps admission diagnostics and waits for overlapping named peers', async () => {
  const parsed = parseDockerTemplate(
    JSON.stringify({
      image: 'sha256:' + 'a'.repeat(64),
      postCreateCommand: { bad: 'bad', peer: 'peer' },
    }),
  );
  if (!parsed.ok) throw Error('fixture');
  const error = withProviderDiagnostic(
    new DockerUncertainExecError('a'.repeat(64)),
    'engine detail',
  );
  let active = 0,
    peak = 0;
  const steps = await stages(parsed.value, async (argv) => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    if (argv[2] === 'bad') throw error;
    return 0;
  });
  expect(peak).toBe(2);
  expect(active).toBe(0);
  expect(steps[0]?.cause).toBe(error);
  expect(steps[0]?.cause).toMatchObject({ providerDiagnostic: 'engine detail' });
  expect(JSON.stringify(steps)).not.toContain('engine detail');
});

it('inserts at the first matching cursor and filters only missing sbin components', () => {
  expect(mergePath('/a:/b:/a', '/a:/c:/sbin:/sbin2:/b:/d', false)).toBe('/a:/c:/sbin2:/b:/d:/a');
  expect(mergePath('/a', '/sbin:/a', true)).toBe('/sbin:/a');
});
it('waits for named peers, continues on interrupt and stops after failure', async () => {
  const plan = parseDockerTemplate(
    JSON.stringify({
      image: 'sha256:' + 'a'.repeat(64),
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
  let deny = true;
  const cause = Error('private grant detail');
  const parsed = parseDockerTemplate(
    JSON.stringify({
      image: 'sha256:' + 'a'.repeat(64),
      remoteUser: '00042',
      remoteEnv: { A: 'explicit' },
      postStartCommand: ['literal', 'a b'],
      postAttachCommand: { bad: 'never', peer: 'true' },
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
    authorize: () => {
      if (deny) return false;
      if (++grants === 5) throw cause;
      return { local: true, exclusive: true, quiescent: true };
    },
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
          marker + 'PATH=/bin\0PWD=/bad\0A=probe\0BASH_FUNC_x%%=() { echo ok; }\0' + marker,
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
  await expect(execute(parsed.value, 'pod', id)).rejects.toMatchObject({ outcome: 'not-applied' });
  expect(calls.map((x) => x.action)).toEqual(['run']);
  calls.length = 0;
  deny = false;
  const steps = await execute(parsed.value, 'pod', id);
  expect(Reflect.get(steps[1] ?? {}, 'cause')).toBe(cause);
  expect(JSON.stringify(steps)).not.toContain('private grant detail');
  expect(steps).toEqual([
    { hook: 'postStartCommand', exitCode: 0 },
    { hook: 'postAttachCommand', member: 'bad', exitCode: null, outcome: 'not-applied' },
    { hook: 'postAttachCommand', member: 'peer', exitCode: 0 },
  ]);
  const marker = calls[3]?.argv?.[2]?.split(' ')[2]?.slice(0, -1);
  expect(marker).toBeTruthy();
  expect(accepted('welcome')).toBe(true);
  expect(accepted(String(marker) + 'PATH=/bin\0' + String(marker))).toBe(true);
  expect(grants).toBe(6);
  expect(calls).toHaveLength(6);
  for (const call of calls.slice(1))
    expect(call).toMatchObject({
      expected: id,
      initPid: 5,
      startedAt: run.startedAt,
      user: '00042',
    });
  expect(calls[3]).toMatchObject({ tty: false, env: [], timeoutMs: 10000 });
  expect(calls[4]).toMatchObject({
    tty: true,
    verb: 'hook',
    cwd: '/home/dev',
    argv: ['literal', 'a b'],
    env: ['PATH=/custom:/bin', 'A=explicit', 'BASH_FUNC_x%%=() { echo ok; }'],
  });
});

it('ignores inherited lifecycle properties even beside a declared command', async () => {
  const parsed = parseDockerTemplate(
    JSON.stringify({ image: 'sha256:' + 'a'.repeat(64), postStartCommand: 'declared' }),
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
it('keeps exported function names out of template-authored environments', () => {
  for (const key of ['remoteEnv', 'containerEnv'])
    expect(
      parseDockerTemplate(
        JSON.stringify({
          image: 'sha256:' + 'a'.repeat(64),
          [key]: { 'BASH_FUNC_x%%': '() { echo ok; }' },
        }),
      ).ok,
    ).toBe(false);
});
