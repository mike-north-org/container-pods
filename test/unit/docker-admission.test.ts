/**
 * Caller authority and transport failure boundaries for exec admission.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 */
import { inspect, format } from 'node:util';
import { expect, it, vi } from 'vitest';
import { DockerUncertainExecError, dockerAdmission } from '../../src/docker/admission.js';
import { DockerTransportError } from '../../src/docker/transport.js';
import type { ExecRequest } from '../../src/exec.js';

const id = 'a'.repeat(64);
const run = { instanceId: id, initPid: 42, startedAt: '2026-01-01T00:00:00Z' };
const config = {
  namespace: 'test',
  daemonId: 'fixture',
  stateDirectory: '/state',
  dockerd: '/bin/dockerd',
  socket: '/socket',
  python: '/python',
  timeoutMs: 1000,
};
it('does not classify a helper preflight receipt as pre-dispatch', async () => {
  const payload = Buffer.from(
    JSON.stringify({ protocol: 1, result: { phase: 'preflight', reason: 'unavailable' } }),
  );
  const frame = Buffer.alloc(4 + payload.length);
  frame.writeUInt32BE(payload.length);
  payload.copy(frame, 4);
  const exec = vi.fn(() =>
    Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '', stdoutBytes: frame }),
  );
  const admit = dockerAdmission({
    ...config,
    exec,
    authorize: () => ({ local: true, exclusive: true, quiescent: true }),
  });
  await expect(admit('pod', run, ['true'])).rejects.toMatchObject({ outcome: 'indeterminate' });
  expect(exec).toHaveBeenCalledTimes(1);
});
it('retains executor rejection identity with admission recovery fields', async () => {
  const rejection = new Error('lost');
  const admit = dockerAdmission({
    ...config,
    exec: () => Promise.reject(rejection),
    authorize: () => ({ local: true, exclusive: true, quiescent: true }),
  });
  const error: unknown = await admit('pod', run, ['true']).catch((value: unknown) => value);
  expect(error).toMatchObject({ outcome: 'indeterminate', instanceId: id, quiescent: false });
  expect((error as Error).cause).toBe(rejection);
});
it('snapshots literal argv before fresh authorization and never replays lost evidence', async () => {
  const argv = ['/bin/tool', '--', '$(literal)', ''];
  const exec = vi.fn((request: ExecRequest) => {
    expect(request.args?.join(' ')).not.toContain('$(literal)');
    return Promise.reject(Error('lost'));
  });
  const grant = vi.fn(() => {
    argv[0] = 'changed';
    return { local: true, quiescent: true, exclusive: true };
  });
  const admit = dockerAdmission({ ...config, exec, authorize: grant });
  const original = argv.slice();
  await expect(
    admit('pod', run, argv, {
      env: { A: 'a b=c' },
      stdin: new Uint8Array([0, 255]),
      user: '100:200',
      cwd: '/work',
    }),
  ).rejects.toMatchObject({ outcome: 'indeterminate', quiescent: false, instanceId: id });
  expect(exec).toHaveBeenCalledTimes(1);
  const wire = Buffer.from(exec.mock.calls[0]?.[0].stdin ?? '');
  expect(JSON.parse(wire.subarray(4).toString())).toMatchObject({
    expected: id,
    initPid: 42,
    startedAt: run.startedAt,
    env: ['A=a b=c'],
    input: 'AP8=',
    user: '100:200',
    cwd: '/work',
    argv: original,
    action: 'admission',
  });
  grant.mockReturnValue({ local: true, exclusive: true, quiescent: false });
  await expect(admit('pod', run, argv)).rejects.toMatchObject({ outcome: 'not-applied' });
  expect(exec).toHaveBeenCalledTimes(1);
});
it('rejects unsafe selection and incomplete argv before calling the executor', async () => {
  const exec = vi.fn(() => Promise.reject(Error('unexpected')));
  const admit = dockerAdmission({
    ...config,
    exec,
    authorize: () => ({ local: true, exclusive: true, quiescent: true }),
  });
  for (const argv of [[], [''], ['a\0b'], new Array<string>(2)])
    await expect(admit('pod', run, argv)).rejects.toMatchObject({ outcome: 'not-applied' });
  await expect(admit('pod', { ...run, instanceId: id.slice(1) }, ['run'])).rejects.toMatchObject({
    outcome: 'not-applied',
  });
  await expect(admit('../pod', run, ['run'])).rejects.toMatchObject({ outcome: 'not-applied' });
  for (const settings of [
    { tty: true, stdin: 'x' },
    { env: { 'A=B': 'x' } },
    { user: '-1' },
    { cwd: '../x' },
    { env: { A: '\0' } },
  ])
    await expect(admit('pod', run, ['x'], settings)).rejects.toMatchObject({
      outcome: 'not-applied',
    });
  await expect(admit('pod', { ...run, initPid: 0 }, ['x'])).rejects.toMatchObject({
    outcome: 'not-applied',
  });
  expect(exec).not.toHaveBeenCalled();
});
it('bounds the caller even if the executor ignores cancellation', async () => {
  const admit = dockerAdmission({
    ...config,
    timeoutMs: 25,
    exec: () => new Promise(() => {}),
    authorize: () => ({ local: true, exclusive: true, quiescent: true }),
  });
  await expect(admit('pod', run, ['run'])).rejects.toMatchObject({
    outcome: 'indeterminate',
    quiescent: false,
    instanceId: id,
  });
});
/** Reject extra fields even when inspection encodes bytes as numeric properties. */
function checkDefaultError(error: DockerUncertainExecError, rejection?: Error) {
  const fields = {
    instanceId: id,
    quiescent: false,
  };
  expect(Object.getOwnPropertySymbols(error)).toEqual([inspect.custom]);
  expect(error).toHaveProperty('outcome', 'indeterminate');
  expect(Object.getOwnPropertyNames(error).sort()).toEqual(
    [...Object.keys(fields), 'outcome', 'cause', 'message', 'stack'].sort(),
  );
  expect(JSON.parse(JSON.stringify(error))).toStrictEqual(fields);
  expect(error.message).toBe('Docker exec outcome is uncertain');
  if (rejection) {
    expect(error.cause).toBe(rejection);
    return;
  }
  expect(error.cause).toBeInstanceOf(DockerTransportError);
  if (!(error.cause instanceof DockerTransportError)) throw Error('Missing cause');
  expect(Reflect.ownKeys(error.cause).sort()).toEqual(['message', 'name', 'stack']);
  expect(error.cause.name).toBe('DockerTransportError');
  expect(error.cause.message).toBe('Docker node transport failed or returned an invalid receipt');
  expect(error.cause).not.toHaveProperty('cause');
}
it.each(['reject', 'malformed'])('limits library diagnostics on %s', async (scenario) => {
  const bytes = new Uint8Array([222, 173, 190, 239]);
  const failure = Object.assign(new DockerTransportError(), {
    stdout: bytes,
    cause: Error('guest-secret'),
  });
  const admit = dockerAdmission({
    ...config,
    authorize: () => ({ local: true, exclusive: true, quiescent: true }),
    exec: () =>
      scenario === 'reject'
        ? Promise.reject(failure)
        : Promise.resolve({
            exitCode: 0,
            signal: null,
            stdout: 'guest-secret',
            stderr: 'daemon-secret',
            stdoutBytes: Buffer.from(bytes),
          }),
  });
  const error: unknown = await admit('pod', run, ['run']).catch((e: unknown) => e);
  if (!(error instanceof DockerUncertainExecError)) throw Error('Expected rejection');
  checkDefaultError(error, scenario === 'reject' ? failure : undefined);
  expect(error.untrustedOutput()).toBeUndefined();
  expect(inspect(error)).not.toContain('guest-secret');
});
it('preserves authorization diagnostics without claiming dispatch', async () => {
  const cause = Object.assign(new DockerTransportError(), { stdout: new Uint8Array([1, 2]) });
  const exec = vi.fn(() => Promise.reject(Error('unexpected')));
  const admit = dockerAdmission({
    ...config,
    exec,
    authorize: () => {
      throw cause;
    },
  });
  const error: unknown = await admit('pod', run, ['run']).catch((e: unknown) => e);
  expect(error).toMatchObject({ outcome: 'not-applied' });
  if (!(error instanceof Error)) throw Error('Expected rejection');
  expect(error.cause).toBe(cause);
  expect(inspect(error)).not.toContain('stdout');
  expect(exec).not.toHaveBeenCalled();
});
it('keeps partial guest and daemon bytes out of default error representations', async () => {
  const stdout = Buffer.from('guest-secret'),
    stderr = Buffer.from('daemon-secret');
  const body = Buffer.from(
    JSON.stringify({
      protocol: 1,
      result: {
        phase: 'sent',
        stdout: stdout.toString('base64'),
        stderr: stderr.toString('base64'),
      },
    }),
  );
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  const admit = dockerAdmission({
    ...config,
    authorize: () => ({ local: true, exclusive: true, quiescent: true }),
    exec: () =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '',
        stderr: '',
        stdoutBytes: Buffer.concat([header, body]),
      }),
  });
  const error: unknown = await admit('pod', run, ['run']).catch((e: unknown) => e);
  if (!(error instanceof DockerUncertainExecError)) throw Error('Expected rejection');
  checkDefaultError(error);
  for (const printed of [
    inspect(error),
    format(error),
    JSON.stringify(error),
    String(error),
    error.message,
    error.stack ?? '',
  ]) {
    for (const bytes of [stdout, stderr]) {
      for (const representation of [
        bytes.toString(),
        inspect(bytes),
        JSON.stringify(bytes),
        JSON.stringify(new Uint8Array(bytes)),
        bytes.toString('base64'),
      ])
        expect(printed).not.toContain(representation);
    }
  }
  const first = error.untrustedOutput();
  if (!first) throw Error('Missing captured output');
  expect(first).toEqual({ stdout, stderr });
  const second = error.untrustedOutput();
  if (!second) throw Error('Missing second capture');
  const streams = [first.stdout, first.stderr, second.stdout, second.stderr];
  expect(new Set(streams.map((stream) => stream.buffer)).size).toBe(4);
  for (const stream of streams) expect(stream.buffer.byteLength).toBe(stream.length);
  first.stdout.fill(0);
  first.stderr.fill(0);
  expect(error.untrustedOutput()).toEqual({ stdout, stderr });
});
it('keeps Engine diagnostics opt-in and separate from the classified error', async () => {
  const data = Buffer.from(
    JSON.stringify({
      protocol: 1,
      result: { phase: 'refused', status: 409 },
      providerDiagnostic: 'daemon-secret',
    }),
  );
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  const admit = dockerAdmission({
    ...config,
    authorize: () => ({ local: true, exclusive: true, quiescent: true }),
    exec: () =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '',
        stderr: '',
        stdoutBytes: Buffer.concat([header, data]),
      }),
  });
  const error: unknown = await admit('pod', run, ['true']).catch((e: unknown) => e);
  expect(error).toMatchObject({ outcome: 'failed', providerDiagnostic: 'daemon-secret' });
  for (const printed of [inspect(error), format(error), String(error), JSON.stringify(error)])
    expect(printed).not.toContain('daemon-secret');
});
