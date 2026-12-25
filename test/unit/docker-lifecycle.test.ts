/**
 * Verify admission and the absence of implicit escalation.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 */
import { expect, it, vi } from 'vitest';
import { fabricatedConformance } from '../support/fabricated-conformance.js';
import {
  dockerScope,
  DockerIndeterminateError,
  DockerUnsupportedError,
} from '../../src/docker/scope.js';
import { parseDockerTemplate } from '../../src/docker/template.js';
import { dockerLifecycle } from '../../src/docker/lifecycle.js';
import { DockerTransportError } from '../../src/docker/transport.js';
import { inspect } from 'node:util';
import { PodReplacedError, StartRefusedError } from '../../src/pod-driver.js';
import type { ExecRequest } from '../../src/exec.js';
import type { PodDriver } from '../../src/pod-driver.js';
const id = 'a'.repeat(64);
const config = {
  socket: '/socket',
  python: '/python',
  stateDirectory: '/state',
  timeoutMs: 1000,
  namespace: 'test',
  daemonId: 'fixture',
  dockerd: '/trusted/dockerd',
  authorize: () => ({ local: true, exclusive: true, quiescent: true }),
  command: ['/fixture'],
  stopSignal: 'TERM' as const,
  timeoutSeconds: 1,
  canStart: () => true,
};
function receipt(result: unknown) {
  const data = Buffer.from(JSON.stringify({ protocol: 1, result })),
    header = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  return Promise.resolve({
    exitCode: 0,
    signal: null,
    stdout: '',
    stderr: '',
    stdoutBytes: Buffer.concat([header, data]),
  });
}
it('classifies lifecycle dispatch from the current invocation', async () => {
  const rejection = new Error('lost reply');
  const exec = vi.fn(() => Promise.reject(rejection));
  const driver = dockerLifecycle({ ...config, exec });
  await expect(driver.stop('pod', { timeoutSeconds: 0 })).rejects.toMatchObject({
    outcome: 'not-applied',
  });
  expect(exec).not.toHaveBeenCalled();
  const failure: unknown = await driver
    .stop('pod', { timeoutSeconds: 1 })
    .catch((error: unknown) => error);
  expect(failure).toMatchObject({ outcome: 'indeterminate' });
  expect((failure as Error).cause).toBe(rejection);
  expect(exec).toHaveBeenCalledTimes(1);
});
it('accepts an attributable pre-effect Engine refusal as failed', async () => {
  const exec = vi.fn(() => receipt({ phase: 'refused', status: 304 }));
  await expect(dockerLifecycle({ ...config, exec }).start('pod')).rejects.toMatchObject({
    outcome: 'failed',
  });
  expect(exec).toHaveBeenCalledTimes(1);
});
it('retains fixed timeout evidence after a dispatched stop', async () => {
  const exec = vi.fn(() => receipt({ phase: 'sent', reason: 'timeout' }));
  await expect(
    dockerLifecycle({ ...config, exec }).stop('pod', { timeoutSeconds: 1 }),
  ).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause: { message: 'Docker operation timed out' },
  });
  expect(exec).toHaveBeenCalledTimes(1);
});
it('rejects unsafe create inputs and denied launch before Exec', async () => {
  const exec = vi.fn(() => receipt(false));
  const d = dockerLifecycle({ ...config, exec, canStart: () => false });
  await expect(d.launch('example:tag', 'pod')).rejects.toBeInstanceOf(StartRefusedError);
  await expect(d.create('../image', 'pod')).rejects.toThrow();
  expect(() => dockerLifecycle({ ...config, exec, stopSignal: 'KILL' as 'TERM' })).toThrow();
  expect(() => dockerLifecycle({ ...config, exec, command: ['', 'bad'] })).toThrow();
  expect(exec).not.toHaveBeenCalled();
});
it('pins the observed identity across a fence and rejects a replacement', async () => {
  const exec = vi.fn((r: ExecRequest) => {
    const data = Buffer.from(r.stdin ?? '')
      .subarray(4)
      .toString();
    if (data.includes('"action":"identity"')) return receipt(id);
    return receipt({ phase: 'preflight', replaced: 'b'.repeat(64) });
  });
  const fence = vi.fn(() => true);
  await expect(
    dockerLifecycle({ ...config, exec, canStartIdentity: fence }).start('pod'),
  ).rejects.toBeInstanceOf(PodReplacedError);
  expect(fence).toHaveBeenCalledWith({ name: 'pod', instanceId: id });
  expect(Buffer.from(exec.mock.calls[1]?.[0].stdin ?? '').toString()).toContain(id);
});
it('never dispatches a second write after uncertain graceful stop', async () => {
  const exec = vi.fn(() => Promise.reject(Error('lost')));
  await expect(
    dockerLifecycle({ ...config, exec }).stop('pod', { timeoutSeconds: 1 }),
  ).rejects.toThrow();
  expect(exec).toHaveBeenCalledTimes(1);
});

it('C19 attributes a failed graceful request without force', async () => {
  const contract = fabricatedConformance.find((c) => c.id === 'C19');
  if (!contract) throw Error('Missing C19');
  let injected = false,
    forces = 0,
    prepared = false;
  const driver = dockerLifecycle({
    ...config,
    exec: (request) => {
      const frame = Buffer.from(request.stdin ?? '')
        .subarray(4)
        .toString();
      if (frame.includes('"action":"image-budget"')) return receipt(exampleImage);
      if (frame.includes('"action":"get"'))
        return receipt({
          name: 'pod',
          instanceId: id,
          creationCount: 0,
          metadata: [],
          rawStatus: 'running',
        });
      if (frame.includes('"verb":"forceStop"')) forces++;
      if (prepared && frame.includes('"verb":"stop"')) {
        injected = true;
        return Promise.reject(Error('lost'));
      }
      return receipt({ phase: 'verified', id });
    },
  });
  await contract.run({
    driver: driver as typeof driver & PodDriver,
    name: 'pod',
    image: 'example:tag',
    timeoutSeconds: 1,
    prepare: () => {
      prepared = true;
    },
    forceStopAttempts: () => forces,
    isInjectedStopFailure: (error) =>
      injected &&
      error instanceof Error &&
      error.cause instanceof Error &&
      error.cause.message === 'lost',
  });
});
const exampleImage = { Id: 'sha256:' + id, RepoTags: ['example:tag', 'example:test'] };
it('validates grace before dispatch and sends legacy admission straight to the lock', async () => {
  const exec = vi.fn(() => receipt({ phase: 'verified', id }));
  const driver = dockerLifecycle({ ...config, exec });
  await expect(driver.stop('pod', { timeoutSeconds: 0 })).rejects.toMatchObject({
    outcome: 'not-applied',
  });
  expect(exec).not.toHaveBeenCalled();
  await driver.start('pod');
  expect(exec).toHaveBeenCalledTimes(1);
});
it.each([id, 'bad', 42])('rejects invalid replacement receipts %s', async (replaced) => {
  const driver = dockerLifecycle({
    ...config,
    exec: () => receipt({ phase: 'preflight', replaced }),
  });
  await expect(driver.forceRemove('pod', { expectedInstanceId: id })).rejects.toMatchObject({
    outcome: 'indeterminate',
  });
});
it('wraps frozen fence refusals without changing the caller error', async () => {
  const refusal = new StartRefusedError('pod');
  Object.freeze(refusal);
  const exec = vi.fn(() => receipt(false));
  const driver = dockerLifecycle({
    ...config,
    exec,
    canStart: () => {
      throw refusal;
    },
  });
  const result = driver.start('pod');
  await expect(result).rejects.toBeInstanceOf(Error);
  await expect(result).rejects.toMatchObject({ outcome: 'not-applied', cause: refusal });
  await result.catch((error: unknown) => {
    if (!(error instanceof Error)) throw Error('Expected typed refusal');
    expect(error.cause).toBe(refusal);
  });
  expect(exec).not.toHaveBeenCalled();
  expect(refusal).not.toHaveProperty('outcome');
});
it.each(['private', 'throwing'])('isolates a %s fence message on typed refusal', async (mode) => {
  const refusal = new StartRefusedError('guest-secret');
  const read = vi.fn(() => {
    throw Error('message getter invoked');
  });
  if (mode === 'throwing') Object.defineProperty(refusal, 'message', { get: read });
  const exec = vi.fn(() => receipt(false));
  const driver = dockerLifecycle({
    ...config,
    exec,
    canStart: () => {
      throw refusal;
    },
  });
  const error: unknown = await driver.start('pod').catch((cause: unknown) => cause);
  expect(read).not.toHaveBeenCalled();
  if (!(error instanceof StartRefusedError)) throw Error('Expected typed refusal');
  expect(error.message).toBe('Start refused for Docker pod');
  expect(error.stack).not.toContain('guest-secret');
  expect(inspect(error)).not.toContain('guest-secret');
  expect(read).not.toHaveBeenCalled();
  expect(error.cause).toBe(refusal);
  expect(Object.keys(error)).not.toContain('cause');
  expect(error).toHaveProperty('outcome', 'not-applied');
  expect(exec).not.toHaveBeenCalled();
});
it('uses fixed text on boolean fence denial', async () => {
  const driver = dockerLifecycle({ ...config, exec: () => receipt(false), canStart: () => false });
  await expect(driver.start('sensitive-pod')).rejects.toMatchObject({
    message: 'Start refused for Docker pod',
    cause: { message: 'Start refused for Docker pod' },
    outcome: 'not-applied',
  });
});
it('preserves the second fence denial after publication', async () => {
  let calls = 0;
  const driver = dockerLifecycle({
    ...config,
    canStart: () => ++calls === 1,
    exec: vi
      .fn(() => receipt({ phase: 'verified', id }))
      .mockImplementationOnce(() => receipt(exampleImage)),
  });
  const failure: unknown = await driver
    .launch('example:tag', 'pod')
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(StartRefusedError);
  expect(failure).toMatchObject({ outcome: 'indeterminate' });
});
it('classifies metadata evidence at the composed boundary', async () => {
  const rejection = new Error('lost');
  const driver = dockerLifecycle({ ...config, exec: () => Promise.reject(rejection) });
  const error: unknown = await driver.setMetadata('pod', {}).catch((value: unknown) => value);
  expect(error).toMatchObject({ outcome: 'indeterminate' });
  expect((error as Error).cause).toBe(rejection);
});
it('retains a revoked proxy executor rejection by identity for metadata', async () => {
  const proxy = Proxy.revocable(new Error('executor rejection'), {});
  proxy.revoke();
  const driver = dockerLifecycle({ ...config, exec: () => Promise.reject(proxy.proxy) });
  const error: unknown = await driver.setMetadata('pod', {}).catch((value: unknown) => value);
  expect(error).toMatchObject({ outcome: 'indeterminate' });
  expect((error as Error).cause).toBe(proxy.proxy);
});
it('preserves the metadata error class for malformed helper receipts', async () => {
  const driver = dockerLifecycle({
    ...config,
    exec: () =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '',
        stderr: '',
        stdoutBytes: Buffer.from('bad'),
      }),
  });
  const error: unknown = await driver.setMetadata('pod', {}).catch((value: unknown) => value);
  expect(error).toBeInstanceOf(DockerIndeterminateError);
  expect(error).toMatchObject({ outcome: 'indeterminate' });
});
it('does not let contradictory replacement fields prove a preflight refusal', async () => {
  const driver = dockerLifecycle({
    ...config,
    exec: () => receipt({ phase: 'preflight', replaced: null, id }),
  });
  await expect(driver.remove('pod', { expectedInstanceId: id })).rejects.toMatchObject({
    outcome: 'indeterminate',
  });
});
it('classifies executor rejection after submitting DELETE as uncertain without retry', async () => {
  const exec = vi.fn<(request: ExecRequest) => Promise<never>>(() =>
    Promise.reject(Error('lost helper response')),
  );
  await expect(dockerLifecycle({ ...config, exec }).remove('pod')).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause: { message: 'lost helper response' },
  });
  expect(exec).toHaveBeenCalledTimes(1);
  expect(
    JSON.parse(
      Buffer.from(exec.mock.calls[0]?.[0].stdin ?? '')
        .subarray(4)
        .toString(),
    ),
  ).toMatchObject({ action: 'lifecycle', verb: 'remove' });
});
it('preserves callback causes even when their type describes an uncertain write', async () => {
  const cause = new DockerIndeterminateError('caller diagnostic');
  const fail = () => {
    throw cause;
  };
  const exec = vi.fn(() => receipt(false));
  const input = { ...config, exec, authorize: fail, canStart: fail };
  for (const call of [
    () => dockerLifecycle(input).start('pod'),
    () => dockerLifecycle(input).remove('pod'),
    () => dockerScope(input).setMetadata('pod', { key: 'value' }),
  ]) {
    const error: unknown = await call().catch((e: unknown) => e);
    expect(error).toMatchObject({ outcome: 'not-applied' });
    if (!(error instanceof Error)) throw Error('Expected rejection');
    expect(error.cause).toBe(cause);
    expect(inspect(error)).not.toContain('caller diagnostic');
  }
  expect(exec).not.toHaveBeenCalled();
});
it('transmits explicit stopped-update placement only when selected', async () => {
  const exec = vi.fn((r: ExecRequest) =>
    receipt(
      Buffer.from(r.stdin ?? '')
        .subarray(4)
        .toString()
        .includes('"action":"image-budget"')
        ? exampleImage
        : { phase: 'verified', id },
    ),
  );
  await dockerLifecycle({ ...config, exec, cgroupParent: 'system.slice' }).create(
    'example:tag',
    'pod',
  );
  await dockerLifecycle({ ...config, exec }).create('example:tag', 'other');
  const frames = exec.mock.calls.map(([r]) =>
    Buffer.from(r.stdin ?? '')
      .subarray(4)
      .toString(),
  );
  expect(frames).toHaveLength(4);
  expect(frames[1]).toContain('"cgroupParent":"system.slice"');
  expect(frames[3]).not.toContain('"cgroupParent"');
});

it.each(['create', 'launch'] as const)(
  '%s snapshots literal creation metadata before callbacks',
  async (method) => {
    const metadata = { token: 'original', ['__proto__']: '雪\n"\\' };
    const exec = vi
      .fn<(req: ExecRequest) => ReturnType<typeof receipt>>(() => Promise.reject(Error('lost')))
      .mockImplementationOnce(() => receipt(exampleImage));
    const mutate = () => {
      metadata.token = 'changed';
      return true;
    };
    const driver = dockerLifecycle({
      ...config,
      exec,
      canStart: mutate,
      authorize: () => {
        mutate();
        return config.authorize();
      },
    });
    await expect(driver[method]('example:tag', 'pod', { metadata })).rejects.toMatchObject({
      outcome: 'indeterminate',
    });
    expect(exec).toHaveBeenCalledTimes(2);
    const req = exec.mock.calls[1]?.[0];
    expect(req?.args?.join(' ')).not.toContain('雪');
    expect(
      JSON.parse(
        Buffer.from(req?.stdin ?? '')
          .subarray(4)
          .toString(),
      ),
    ).toMatchObject({
      verb: 'create',
      entries: [
        ['token', 'original'],
        ['__proto__', '雪\n"\\'],
      ],
    });
  },
);
it('rejects unsafe initial metadata before the launch fence or dispatch', async () => {
  const exec = vi.fn(() => Promise.reject(Error()));
  const canStart = vi.fn(() => true);
  const driver = dockerLifecycle({ ...config, exec, canStart });
  const getter = vi.fn(() => 'secret');
  for (const metadata of [
    { token: '\ud800' },
    Object.defineProperty({}, 'token', { get: getter, enumerable: true }) as Record<string, string>,
  ]) {
    await expect(driver.launch('example:tag', 'pod', { metadata })).rejects.toMatchObject({
      outcome: 'not-applied',
    });
  }
  expect(getter).not.toHaveBeenCalled();
  expect(canStart).not.toHaveBeenCalled();
  expect(exec).not.toHaveBeenCalled();
});

it('reserves half of inspect for other fields after JSON encodes the label twice', async () => {
  const exec = vi
    .fn(() => receipt({ phase: 'verified', id }))
    .mockImplementationOnce(() => receipt(exampleImage));
  const d = dockerLifecycle({ ...config, exec });
  const empty = JSON.stringify(JSON.stringify({ token: 't', value: '' })).length;
  // Each quote becomes four bytes in the outer JSON string.
  const quotes = '"'.repeat(Math.floor((2 * 1024 ** 2 - empty) / 4));
  await d.create('example:tag', 'pod', { metadata: { token: 't', value: quotes } });
  for (const value of [quotes + '"', '<'.repeat(360000), '"'.repeat(1100000)]) {
    await expect(
      d.create('example:tag', 'pod', { metadata: { token: 't', value } }),
    ).rejects.toMatchObject({ outcome: 'not-applied', cause: expect.any(RangeError) as unknown });
  }
  expect(exec).toHaveBeenCalledTimes(2);
});

it.each(['executor', 'parser', 'receipt'])(
  'keeps only caller rejection identity on launch identity read (%s)',
  async (mode) => {
    const sentinel = Error('private text');
    let calls = 0;
    const driver = dockerLifecycle({
      ...config,
      canStartIdentity: () => true,
      exec: async () => {
        if (++calls === 1) return receipt(exampleImage);
        if (calls === 2) return receipt({ phase: 'verified', id });
        if (mode === 'executor') throw sentinel;
        if (mode === 'receipt') return receipt({ unexpected: 'private text' });
        const result = await receipt('private text');
        result.stdoutBytes[4] = 33;
        return result;
      },
    });
    const failure: unknown = await driver
      .launch('example:tag', 'pod')
      .catch((error: unknown) => error);
    expect(calls).toBe(3);
    expect(failure).toMatchObject({ outcome: 'indeterminate' });
    expect(inspect(failure)).not.toContain('private text');
    if (mode === 'executor') expect((failure as Error).cause).toBe(sentinel);
    else expect(inspect((failure as Error).cause)).not.toContain('private text');
    if (mode === 'parser') expect((failure as Error).cause).toBeInstanceOf(DockerTransportError);
  },
);
it('refuses inherited configuration overflow without a create dispatch', async () => {
  const exec = vi.fn(() => receipt('too-large'));
  await expect(
    dockerLifecycle({ ...config, exec }).create('example:tag', 'pod'),
  ).rejects.toMatchObject({ outcome: 'not-applied', cause: expect.any(RangeError) as unknown });
  expect(exec).toHaveBeenCalledTimes(1);
});

it.each(['create', 'launch'] as const)(
  '%s preserves the typed unsupported image preflight refusal',
  async (method) => {
    const exec = vi.fn(() => receipt('unsupported'));
    const driver = dockerLifecycle({ ...config, exec });
    const failure: unknown = await driver[method]('example:tag', 'pod').catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(DockerUnsupportedError);
    expect(failure).toMatchObject({ outcome: 'not-applied' });
    expect(exec).toHaveBeenCalledTimes(1);
  },
);
it('preserves pre-start lookup rejection before dispatch', async () => {
  const cause = Error('identity unavailable');
  const exec = vi.fn(() => Promise.reject(cause));
  const driver = dockerLifecycle({ ...config, exec, canStartIdentity: () => true });
  const error = await driver.start('pod').catch((e: unknown) => e);
  expect(error).toMatchObject({ outcome: 'not-applied' });
  expect((error as Error).cause).toBe(cause);
  expect(exec).toHaveBeenCalledTimes(1);
});
it('preserves a fence rejection even when its prototype chain throws', async () => {
  const cause: unknown = Object.create(
    new Proxy(
      {},
      {
        getPrototypeOf() {
          throw Error('trap');
        },
      },
    ),
  );
  const exec = vi.fn(() => receipt(false));
  const driver = dockerLifecycle({
    ...config,
    exec,
    canStart: () => {
      throw cause;
    },
  });
  const error = await driver.start('pod').catch((e: unknown) => e);
  expect((error as { outcome: string }).outcome).toBe('not-applied');
  expect((error as Error).cause === cause).toBe(true);
  expect(exec).not.toHaveBeenCalled();
});

it('admits only parser-owned image plans with fully supported settings and independent grants', async () => {
  const exec = vi.fn(() => receipt(null));
  const driver = dockerLifecycle({
    ...config,
    exec,
    memorySwap: 134217728,
    cgroupParent: 'system.slice',
  });
  for (const fields of [
    { forwardPorts: [80] },
    { appPort: 80 },
    { mounts: ['type=bind,source=/x,target=/y'] },
    { mounts: ['type=bind,source=/x,target=/y,bind-recursive=disabled'] },
    ...[
      { cpuWeight: { action: 'set', value: 5 } },
      { nice: { action: 'clear' } },
      { memoryMax: { action: 'clear' } },
      { memoryMax: { action: 'set', value: 268435456 } },
      { memoryMax: { action: 'set', value: 67108864 }, nice: { action: 'set', value: 1 } },
    ].map((settings) => ({ customizations: { 'container-pods': { settings } } })),
  ]) {
    const parsed = parseDockerTemplate(JSON.stringify({ image: 'example:test', ...fields }));
    if (!parsed.ok) {
      expect(Object.keys(fields)[0]).not.toBe('customizations');
      continue;
    }
    await expect(driver.createTemplate(parsed.value, 'pod')).rejects.toMatchObject({
      outcome: 'not-applied',
    });
  }
  const p = parseDockerTemplate('{"image":"example:test"}');
  if (!p.ok) throw Error(p.error);
  await expect(driver.createTemplate({ ...p.value }, 'pod')).rejects.toMatchObject({
    outcome: 'not-applied',
  });
  expect(exec).not.toHaveBeenCalled();
});

it('requires authority before the identity fence and stops on denial before node work', async () => {
  const events: string[] = [];
  const parsed = parseDockerTemplate('{"image":"example:test"}');
  if (!parsed.ok) throw Error(parsed.error);
  const driver = dockerLifecycle({
    ...config,
    authorize: () => {
      events.push('grant');
      return config.authorize();
    },
    canStartIdentity: ({ name }) => {
      events.push(name);
      return false;
    },
    exec: () => {
      events.push('exec');
      return receipt(null);
    },
  });
  await expect(driver.createTemplate(parsed.value, 'pod')).rejects.toBeInstanceOf(
    StartRefusedError,
  );
  expect(events).toEqual(['grant', 'pod']);
});

it('attributes a bind refusal only to the start it prevented', async () => {
  const denial = { phase: 'preflight', reason: 'bind' };
  const driver = dockerLifecycle({ ...config, exec: () => receipt(denial) });
  await expect(driver.start('pod')).rejects.toMatchObject({ outcome: 'not-applied' });
  const restart = dockerLifecycle({
    ...config,
    exec: vi
      .fn()
      .mockImplementationOnce(() => receipt({ phase: 'verified', id }))
      .mockImplementationOnce(() => receipt(denial)),
  });
  await expect(restart.restart('pod')).rejects.toMatchObject({ outcome: 'indeterminate' });
});

it('preserves a locked create refusal after successful image budgeting', async () => {
  const parsed = parseDockerTemplate('{"image":"example:test"}');
  if (!parsed.ok) throw Error(parsed.error);
  let calls = 0;
  const driver = dockerLifecycle({
    ...config,
    exec: () =>
      receipt(++calls === 1 ? exampleImage : { phase: 'preflight', reason: 'unsupported' }),
  });
  await expect(driver.createTemplate(parsed.value, 'pod')).rejects.toMatchObject({
    outcome: 'not-applied',
  });
  expect(calls).toBe(2);
});
/** @see https://github.com/distribution/reference/blob/v0.6.0/regexp.go */
import { ambiguousHubNames, references } from '../support/docker-references.js';
import { lifecycleOperations } from '../../src/docker/lifecycle-source.js';
import {
  classifyImage,
  imageClassifierSource,
  imageSelector,
} from '../../src/docker/image-reference.js';
import { spawnSync as runClassifier } from 'node:child_process';
import { parseDockerTemplate as parseReference } from '../../src/index.js';
it('agrees on local image kinds and pins only full IDs before create', async () => {
  const python = runClassifier(
    'python3',
    [
      '-I',
      '-S',
      '-c',
      'import re, json, sys\n' +
        imageClassifierSource +
        String.raw`
import tempfile, contextlib, fcntl
vectors=json.load(sys.stdin)
for ref,expected,*_ in vectors: assert image_kind(ref)==expected,ref
# Supply the node interfaces around the actual lifecycle program. The Engine
# double records publication even if subsequent verification fails.
def require(ok):
    if not ok: raise ValueError()
def inspect_size(value): return len(json.dumps(value))
def inventory(name): return {}
def root_identity(): return 'root'
def strings(value): return value
def fits_metadata(value): return True
@contextlib.contextmanager
def locked(name):
    global held
    with tempfile.TemporaryFile() as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        held=True
        try: yield
        finally: held=False
def read_engine(path,method=b'GET',payload=None,expected=200):
    assert held or action=='image-budget'
    if path.startswith(b'/v1.47/images/'):
        lookups.append(path)
        return image
    if method==b'POST':
        posts.append(json.loads(payload))
        return dict(Id='c'*64)
    body=posts[0]
    return dict(Id='c'*64,Name=prefix+name,Config=body,Image=body['Image'],Path='sleep',Args=[],State=dict(Status='created',Running=False,Paused=False,Dead=False,Restarting=False))
LIMIT=4194304
prefix,label,namespace='/cp.ns.','org.test.','ns'
action='lifecycle'
request=dict(name='pod',verb='create',entries=[],argv=['sleep'],signal='TERM')
` +
        lifecycleOperations +
        String.raw`
for ref,kind,*pair in vectors:
    if not kind:
        held=dispatched=acknowledged=False
        posts,lookups=[],[]
        request['image']=ref
        assert outcome()['phase']=='preflight' and not lookups and not posts,ref
        continue
    digest='sha256:'+'f'*64
    for mismatch in (False,True):
        held=dispatched=acknowledged=False
        posts,lookups=[],[]
        request['image']=ref
        alias=pair[0] if pair else ref.replace(':tag@','@')
        image=dict(Id=digest,Config={},RepoTags=[alias],RepoDigests=[alias])
        if mismatch:
            image.update(Id='sha256:'+'abcd'*16,RepoTags=['other:tag'],RepoDigests=['wrong@'+digest])
        # Verify admission separately so a rejected preview cannot mask a
        # missing check on the locked path.
        action='image-budget'
        try: evidence=create()
        except ValueError: assert mismatch,ref
        else: assert not mismatch and evidence['Id']==digest,ref
        assert not posts and len(lookups)==1
        if pair: assert lookups==[b'/v1.47/images/'+pair[1].encode()+b'/json'],ref
        lookups.clear()
        action='lifecycle'
        result=outcome()
        assert len(lookups)==1 and not held,ref
        assert len(posts)==int(not mismatch),(ref,result)
        if not mismatch: assert result['phase']=='verified',result
`,
    ],
    { input: JSON.stringify(references), encoding: 'utf8' },
  );
  expect(python.stderr).toBe('');
  expect(python.status).toBe(0);
  for (const [ref, kind, reported, canonical] of references) {
    if (typeof ref !== 'string') throw Error('fixture');
    expect(classifyImage(ref), ref).toBe(kind);
    if (canonical) expect(imageSelector(ref)?.canonical, ref).toBe(canonical);
    expect(parseReference(JSON.stringify({ image: ref })).ok, ref).toBe(kind !== null);
    let calls = 0;
    const driver = dockerLifecycle({
      ...config,
      exec: () =>
        receipt(
          ++calls === 1
            ? {
                Id: 'sha256:' + 'f'.repeat(64),
                RepoTags: [reported ?? ref],
                RepoDigests: [reported ?? ref.replace(':tag@', '@')],
              }
            : { phase: 'verified', id },
        ),
    });
    if (kind === null) await expect(driver.create(ref, 'pod')).rejects.toBeDefined();
    else await driver.create(ref, 'pod');
    expect(calls, ref).toBe(kind === null ? 0 : 2);
    if (kind) {
      const lookup = vi.fn(() =>
        receipt({ Id: 'sha256:' + 'abcd'.repeat(16), RepoTags: ['other:tag'], RepoDigests: [] }),
      );
      await expect(
        dockerLifecycle({ ...config, exec: lookup }).create(ref, 'pod'),
      ).rejects.toBeDefined();
      expect(lookup).toHaveBeenCalledTimes(1);
    }
  }
});
it.each(ambiguousHubNames)('refuses ambiguous Hub selector %s before lookup', async (image) => {
  const exec = vi.fn(() => receipt(exampleImage));
  const driver = dockerLifecycle({ ...config, exec });
  const message =
    'Ambiguous Docker Hub namespace. Use a full image ID or an unambiguous named digest instead.';
  expect(parseReference(JSON.stringify({ image }))).toEqual({
    ok: false,
    error: 'Unsupported template key: image (' + message + ')',
  });
  for (const method of ['create', 'launch'] as const)
    await expect(driver[method](image, 'pod')).rejects.toMatchObject({
      outcome: 'not-applied',
      message,
    });
  expect(exec).not.toHaveBeenCalled();
});
