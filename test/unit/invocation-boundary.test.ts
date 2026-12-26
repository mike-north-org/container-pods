/** The boundary derives outcomes solely from dispatch and refusal evidence. */
import { expect, it } from 'vitest';
import {
  classifyInvocation,
  dispatchMutation,
  markLibraryError,
  mutationBoundaryRegistry,
  wrapMutation,
} from '../../src/invocation-boundary.js';
import { BareLockError } from '../../src/bare/error.js';
import { createBareMacosDriver } from '../../src/bare-driver.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { createDockerDriver } from '../../src/docker-driver.js';
import '../../src/guest-update.js';
import { LxdOperationDeadlineError } from '../../src/lxd/deadline.js';

it('keeps an undefined refusal after dispatch classified as failed', async () => {
  const error = await classifyInvocation('fixture', async (boundary) => {
    await boundary.dispatch(() => Promise.resolve());
    throw boundary.refusal(undefined);
  }).catch((value: unknown) => value);
  expect((error as { outcome: string }).outcome).toBe('failed');
});

it('retains a frozen executor deadline from another call as its exact cause', async () => {
  const foreign = Object.freeze(
    markLibraryError(new LxdOperationDeadlineError('inner', 'not-applied')),
  );
  const error = await classifyInvocation('outer', () =>
    dispatchMutation(() => Promise.reject(foreign)),
  ).catch((value: unknown) => value);
  expect(error).toMatchObject({ outcome: 'indeterminate', cause: foreign });
  expect(foreign.outcome).toBe('not-applied');
});

it('treats an expired observation after a confirmed refusal as not applied', async () => {
  const error = await classifyInvocation(
    'fixture',
    async (boundary) => {
      await boundary.dispatch(() => Promise.resolve());
      boundary.refusal(new Error('refused'));
      throw boundary.deadline(
        markLibraryError(new LxdOperationDeadlineError('fixture', 'not-applied')),
      );
    },
    (value): value is Error => value instanceof LxdOperationDeadlineError,
  ).catch((value: unknown) => value);
  expect((error as { outcome: string }).outcome).toBe('not-applied');
});

it('registers every public mutation when the drivers are constructed', () => {
  const exec = () => Promise.reject(new Error('unexpected executor call'));
  createBareMacosDriver({ exec, python: '/python', root: '/pods', startFence: () => true });
  createLxdDriver({ exec, project: 'default', canStart: () => true });
  createLxdDriver({ exec, connection: { kind: 'ambient-cli' }, canStart: () => true });
  const dockerOptions = {
    exec,
    socket: '/socket',
    python: '/python',
    stateDirectory: '/state',
    timeoutMs: 1000,
    namespace: 'test',
    daemonId: 'fixture',
    dockerd: '/dockerd',
    authorize: () => ({ local: true, exclusive: true, quiescent: true }),
    command: 'image' as const,
    stopSignal: 'TERM' as const,
    timeoutSeconds: 1,
    canStart: () => true,
  };
  createDockerDriver({ ...dockerOptions, memorySwap: 'disabled' });
  expect(mutationBoundaryRegistry.has('docker.exec')).toBe(true);
  for (const method of [
    'buildTemplate',
    'createTemplate',
    'runTemplateHooks',
    'apply',
    'create',
    'launch',
    'start',
    'restart',
    'resume',
    'stop',
    'pause',
    'forceStop',
    'remove',
    'forceRemove',
    'setMetadata',
  ])
    expect(mutationBoundaryRegistry.has(`docker.${method}`), `docker.${method}`).toBe(true);
  for (const method of ['export', 'import'])
    expect(mutationBoundaryRegistry.has(`docker.${method}`), `docker.${method}`).toBe(true);
  const shared = [
    'create',
    'launch',
    'start',
    'stop',
    'forceStop',
    'restart',
    'pause',
    'resume',
    'remove',
    'forceRemove',
    'apply',
    'setMetadata',
    'export',
    'import',
  ];
  const lxdOnly = [
    'createWithOptions',
    'addDiskDevice',
    'addProxyDevice',
    'addTunDevice',
    'setEnvironment',
    'pinIPv4',
    'prepare',
  ];
  for (const method of shared) {
    expect(mutationBoundaryRegistry.has(`bare.${method}`), `bare.${method}`).toBe(true);
    expect(mutationBoundaryRegistry.has(`lxd.${method}`), `lxd.${method}`).toBe(true);
    expect(mutationBoundaryRegistry.has(`lxd-ambient.${method}`), `lxd-ambient.${method}`).toBe(
      true,
    );
  }
  for (const method of lxdOnly)
    expect(mutationBoundaryRegistry.has(`lxd.${method}`), `lxd.${method}`).toBe(true);
  for (const method of lxdOnly)
    expect(mutationBoundaryRegistry.has(`lxd-ambient.${method}`), `lxd-ambient.${method}`).toBe(
      true,
    );
  expect(mutationBoundaryRegistry.has('guest.update')).toBe(true);
});

it('registers each method when it is wrapped, before it is called', async () => {
  const wrapped = wrapMutation('fixture.method', (_boundary, value: number) =>
    Promise.resolve(value + 1),
  );
  expect(mutationBoundaryRegistry.has('fixture.method')).toBe(true);
  await expect(wrapped(3)).resolves.toBe(4);
});

it('records nested write dispatches independently across concurrent invocations', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = classifyInvocation('first', async () => {
    await dispatchMutation(() => Promise.resolve());
    await gate;
    throw new Error('first');
  }).catch((error: unknown) => error);
  const second = classifyInvocation('second', () => {
    release();
    return Promise.reject(new Error('second'));
  }).catch((error: unknown) => error);
  expect(await first).toMatchObject({ outcome: 'indeterminate' });
  expect(await second).toMatchObject({ outcome: 'not-applied' });
});

it.each([
  { dispatch: false, refusal: false, outcome: 'not-applied' },
  { dispatch: true, refusal: false, outcome: 'indeterminate' },
  { dispatch: true, refusal: true, outcome: 'failed' },
] as const)(
  'classifies invocation from its own evidence: $outcome',
  async ({ dispatch, refusal, outcome }) => {
    const cause = new Error('provider text');
    const error: unknown = await classifyInvocation('test', async (boundary) => {
      if (dispatch) {
        await boundary.dispatch(() => Promise.resolve());
        if (refusal) throw boundary.refusal(cause);
      }
      throw cause;
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ outcome, message: 'Mutation failed', cause });
  },
);

it('does not treat a refusal after an earlier successful write as failure without effects', async () => {
  const error: unknown = await classifyInvocation('test', async (boundary) => {
    await boundary.dispatch(() => Promise.resolve());
    await boundary.dispatch(() => Promise.resolve());
    throw boundary.refusal(new Error('refused'));
  }).catch((caught: unknown) => caught);
  expect(error).toMatchObject({ outcome: 'indeterminate' });
});

it('classifies a confirmed pre-effect refusal without hiding earlier writes', async () => {
  for (const earlierWrite of [false, true]) {
    const error: unknown = await classifyInvocation('test', async (boundary) => {
      if (earlierWrite) await boundary.dispatch(() => Promise.resolve());
      await boundary.dispatch(() => Promise.resolve());
      throw boundary.preEffectRefusal(new Error('refused before mutation'));
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ outcome: earlierWrite ? 'indeterminate' : 'not-applied' });
  }
});

it('preserves a library typed error while assigning the invocation outcome', async () => {
  const original = markLibraryError(new BareLockError('/pods/lock'));
  const failure: unknown = await classifyInvocation(
    'test',
    () => Promise.reject(original),
    (value): value is BareLockError => value instanceof BareLockError,
  ).catch((error: unknown) => error);
  expect(failure).toBe(original);
  expect(failure).toMatchObject({
    outcome: 'not-applied',
    path: '/pods/lock',
    name: 'BareLockError',
  });
});

it('distinguishes a locally created typed error from a caller-created instance of the same class', async () => {
  const caller = new BareLockError('/caller');
  const local = markLibraryError(new BareLockError('/local'));
  const check = (error: unknown): error is BareLockError => error instanceof BareLockError;
  const first: unknown = await classifyInvocation(
    'owner',
    () => Promise.reject(caller),
    check,
  ).catch((error: unknown) => error);
  const second: unknown = await classifyInvocation(
    'owner',
    () => Promise.reject(local),
    check,
  ).catch((error: unknown) => error);
  expect(first).toMatchObject({ outcome: 'not-applied', cause: caller });
  expect('outcome' in caller).toBe(false);
  expect(second).toBe(local);
  expect(local).toMatchObject({ outcome: 'not-applied' });
});

it('wraps executor errors and prior outcomes without exposing their messages', async () => {
  const original = Object.assign(new Error('provider-sentinel-42'), { outcome: 'failed' });
  const failure: unknown = await classifyInvocation('test', (boundary) =>
    boundary.dispatch(() => Promise.reject(original)),
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({
    message: 'Mutation failed',
    outcome: 'indeterminate',
    cause: original,
  });
});

it('wraps a proxy that hides its assigned outcome', async () => {
  const original = new BareLockError('/pods/lock');
  const proxy = new Proxy(original, {
    get(target, key, receiver) {
      return key === 'outcome' ? undefined : (Reflect.get(target, key, receiver) as unknown);
    },
  });
  markLibraryError(proxy);
  const failure: unknown = await classifyInvocation(
    'test',
    () => Promise.reject(proxy),
    (value): value is BareLockError => value instanceof BareLockError,
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({ outcome: 'not-applied', cause: proxy });
});

it('wraps a proxy that throws itself when classification is attached', async () => {
  const target = new BareLockError('/pods/lock');
  const proxy = new Proxy(target, {
    defineProperty() {
      throw proxy;
    },
  });
  markLibraryError(proxy);
  const failure: unknown = await classifyInvocation(
    'test',
    () => Promise.reject(proxy),
    (value): value is BareLockError => value === proxy,
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({ outcome: 'not-applied', cause: proxy });
});
