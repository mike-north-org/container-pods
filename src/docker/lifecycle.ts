/** Admission callbacks run outside locks and never select a replacement. */
import { swapOption, type MemorySwap } from './memory.js';
import { types } from 'node:util';
import {
  PodReplacedError,
  StartRefusedError,
  type PodDriver,
  type PodIdentityOptions,
  type PodStartIdentity,
} from '../pod-driver.js';
import { isPodName } from '../pod-name.js';
import {
  expected,
  metadataPairs,
  checkMetadataSize,
  checkSelection,
  requireAuthority,
  DockerUnsupportedError,
  DockerIndeterminateError,
  bindScope,
  dockerScope,
  type Scope,
} from './scope.js';
import { dispatch, option, DockerTransportError } from './transport.js';
import { structuredRefusal, observeExecutor } from '../invocation-boundary.js';
import { dockerMutation } from './mutation.js';
import { markLibraryError } from '../error-ownership.js';

interface Options extends Scope {
  /** Bind a combined total at creation. Omission leaves the pod ineligible for memory updates. */
  memorySwap?: MemorySwap;
  /** Explicit systemd parent for verifiable stopped updates. Omit to inherit daemon placement. */
  cgroupParent?: 'system.slice';
  /** Preserve image defaults or replace both command vectors. */
  command: 'image' | readonly string[];
  /** Graceful signal persisted with the container. */
  stopSignal: 'TERM' | 'INT' | 'HUP' | 'QUIT' | 'USR1' | 'USR2';
  /** Grace period for restart. */
  timeoutSeconds: number;
  /** Legacy admission before any executor call. Thrown errors are preserved as causes. */
  canStart: (name: string) => boolean | Promise<boolean>;
  /** Opt into observation before admission. Thrown errors are preserved as causes. */
  canStartIdentity?: (pod: PodStartIdentity) => boolean | Promise<boolean>;
}
function check(ok: unknown): asserts ok {
  if (!ok) throw TypeError('Invalid Docker lifecycle request');
}
function seconds(value: unknown) {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
  return value;
}
/** Snapshot dense own argv without invoking caller methods. */
function command(value: unknown) {
  if (value === 'image') return value;
  check(Array.isArray(value) && !types.isProxy(value) && value.length > 0);
  return Array.from({ length: value.length }, (_, index) => {
    const arg = option(value, String(index));
    check(
      typeof arg === 'string' &&
        (index > 0 || arg.length > 0) &&
        !/\p{Cs}/u.test(arg) &&
        !arg.includes('\0'),
    );
    return arg;
  });
}
interface ForceOptions extends PodIdentityOptions {
  /** Explicitly discard pending execs for this force operation. This cannot cancel
   * daemon work. Reconcile before reuse or remove the publication permanently. */
  discardPendingExecs?: boolean;
}
function forceOptions(o?: ForceOptions) {
  return {
    discardPendingExecs:
      o !== undefined &&
      Object.hasOwn(o, 'discardPendingExecs') &&
      option(o, 'discardPendingExecs') === true,
  };
}
interface CreationOptions extends PodIdentityOptions {
  /** Immutable creation keys. Labels are visible to Engine clients.
   * The encoded label shares a 2 MiB budget with configuration in inspect and with expanded exposed ports in the named summary. */
  readonly metadata?: Readonly<Record<string, string>>;
}

/** Freeze the caller's selection and token before any asynchronous fence. */
function creation(options?: CreationOptions) {
  const id = expected(options);
  const entries =
    options && 'metadata' in options ? metadataPairs(option(options, 'metadata')) : [];
  checkMetadataSize(entries);
  return { id, entries };
}

type Methods = {
  /** Publish initial metadata atomically. Launch starts only the resulting full ID. Never write the creation token key with setMetadata. */
  [K in 'create' | 'launch']: (image: string, name: string, o?: CreationOptions) => Promise<void>;
} & {
  forceStop: (name: string, o?: ForceOptions) => Promise<void>;
  forceRemove: (name: string, o?: ForceOptions) => Promise<void>;
} & Pick<PodDriver, 'start' | 'restart' | 'stop' | 'pause' | 'resume' | 'remove'>;
function canonical(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}
/** Keep shared fence and replacement error identities for callers using instanceof. */
function mutation<A extends unknown[]>(name: string, perform: (...args: A) => Promise<void>) {
  return dockerMutation(
    `docker.${name}`,
    (_boundary, ...args: A) => perform(...args),
    (error): error is Error =>
      error instanceof StartRefusedError ||
      error instanceof PodReplacedError ||
      error instanceof DockerUnsupportedError ||
      error instanceof DockerIndeterminateError,
  );
}
/**
 * Pass a unique, non-secret token in create or launch metadata. After failure,
 * resolveCreation reads the original label. Later metadata may add keys but
 * cannot change a key published with the container. Fence later calls with the
 * observed instanceId. Absence cannot exclude a pending Engine create.
 * Full-ID addressing requires caller serialization and stable socket and state
 * directory authority. Each write needs a fresh grant confirming locality,
 * exclusivity and quiescence. Reconcile indeterminate effects before granting
 * another mutation. An indeterminate exec invalidates earlier grants for
 * this publication. Withhold start, restart and resume until reconciled.
 * Callers must serialize grants because an already dispatched operation
 * cannot be revoked by a later result. Fences run outside the lock and may refuse either step.
 * @internal
 */
export function dockerLifecycle(input: Options): Methods & ReturnType<typeof dockerScope> {
  const { connection, base, authorize: grant } = bindScope(input);
  const scope = dockerScope(input);
  const cgroupParent = Object.hasOwn(input, 'cgroupParent')
    ? option(input, 'cgroupParent')
    : undefined;
  check(cgroupParent === undefined || cgroupParent === 'system.slice');
  const memorySwap = Object.hasOwn(input, 'memorySwap') ? swapOption(input) : undefined;
  const argv = command(option(input, 'command')),
    signal = option(input, 'stopSignal'),
    timeout = seconds(option(input, 'timeoutSeconds'));
  check(
    typeof signal === 'string' && ['TERM', 'INT', 'HUP', 'QUIT', 'USR1', 'USR2'].includes(signal),
  );
  const legacy = option(input, 'canStart') as Options['canStart'];
  const identity = Object.hasOwn(input, 'canStartIdentity')
    ? (option(input, 'canStartIdentity') as Options['canStartIdentity'])
    : undefined;
  check(typeof legacy === 'function' && (identity === undefined || typeof identity === 'function'));
  function authorize(name: string) {
    check(isPodName(name));
  }
  async function fence(name: string, id?: string) {
    authorize(name);
    try {
      const allowed: unknown = await observeExecutor(async () =>
        identity ? identity(id === undefined ? { name } : { name, instanceId: id }) : legacy(name),
      );
      if (allowed !== true) throw new StartRefusedError('Docker pod');
    } catch (cause) {
      // Even a plain thrown object can inherit from a proxy with a throwing trap.
      let refused: boolean;
      try {
        refused = !types.isProxy(cause) && cause instanceof StartRefusedError;
      } catch {
        throw cause;
      }
      if (!refused) throw cause;
      // A caller's message can contain secrets or invoke a throwing getter.
      const refusal = new StartRefusedError('Docker pod');
      Object.defineProperty(refusal, 'cause', { value: cause, configurable: true, writable: true });
      throw markLibraryError(refusal);
    }
  }
  async function write(name: string, verb: string, id?: string, extra: object = {}) {
    authorize(name);
    requireAuthority(grant, name, base.dockerd);
    const request = { ...base, action: 'lifecycle', name, verb, expected: id, ...extra };
    const result = await dispatch(connection, request);
    // An invalid receipt provides no evidence about whether the write ran.
    if (typeof result === 'object' && result !== null && Object.hasOwn(result, 'phase')) {
      const receipt = result as Record<string, unknown>;
      const phase = receipt.phase;
      if (Object.keys(receipt).length !== 2) throw new DockerTransportError();
      if (phase === 'verified' && canonical(receipt.id) && (id === undefined || receipt.id === id))
        return receipt.id;
      if (phase === 'preflight') {
        if (Object.hasOwn(receipt, 'replaced')) {
          const actual = receipt.replaced;
          if (id !== undefined && (actual === null || (canonical(actual) && actual !== id)))
            throw markLibraryError(new PodReplacedError(id, actual ?? undefined));
        } else {
          if (receipt.reason === 'pending-exec') throw Error('Pending Docker exec');
          if (receipt.reason === 'unsupported')
            throw markLibraryError(new DockerUnsupportedError());
          if (receipt.reason !== 'operation' && receipt.reason !== 'timeout')
            throw new DockerTransportError();
          throw Error('Docker lifecycle preflight rejected');
        }
      }
      if (phase === 'refused' && verb === 'start' && receipt.status === 304)
        throw structuredRefusal(Error('Engine reported already started'));
      if (phase === 'sent' || phase === 'acknowledged') {
        throw Error(
          receipt.reason === 'timeout'
            ? 'Docker operation timed out'
            : 'Docker mutation did not complete',
        );
      }
    }
    throw new DockerTransportError();
  }
  async function create(image: string, name: string, { id, entries }: ReturnType<typeof creation>) {
    check(
      typeof image === 'string' &&
        image.length <= 255 &&
        /^(?:sha256:[a-f0-9]{64}|(?:[a-z0-9]+(?:[._-][a-z0-9]+)*\/)*[a-z0-9]+(?:[._-][a-z0-9]+)*:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127})$/.test(
          image,
        ),
    );
    // Pin the exact image inspected for inherited configuration before
    // dispatching a mutation. The writer repeats the check before POST.
    authorize(name);
    requireAuthority(grant, name, base.dockerd);
    check(typeof signal === 'string');
    const digest = await dispatch(connection, {
      ...base,
      action: 'image-budget',
      verb: 'create',
      name,
      image,
      argv,
      signal,
      ...(cgroupParent === 'system.slice' ? { cgroupParent } : {}),
      ...(memorySwap === undefined ? {} : { memorySwap }),
      entries,
    });
    if (digest === 'unsupported') throw markLibraryError(new DockerUnsupportedError());
    if (digest === 'too-large')
      throw new RangeError('Docker configuration exceeds the response budget');
    check(typeof digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(digest));
    if (image.startsWith('sha256:')) check(image === digest);
    return write(name, 'create', id, {
      image: digest,
      argv,
      signal,
      memorySwap,
      cgroupParent,
      entries,
    });
  }
  async function admit(name: string, verb: string, id?: string) {
    authorize(name);
    if (!identity) {
      await fence(name);
      return write(name, verb, id, { timeout });
    }
    const observed = await dispatch(connection, {
      ...base,
      action: 'identity',
      name,
      expected: id,
    });
    checkSelection(observed, id);
    check(observed === null || canonical(observed));
    const actual = observed ?? undefined;
    if (id !== undefined && actual !== id) throw markLibraryError(new PodReplacedError(id, actual));
    check(actual);
    await fence(name, actual);
    return write(name, verb, actual, { timeout });
  }
  /** Once the first write succeeds, even a local refusal leaves a partial effect. */
  async function finish(name: string, id: string) {
    await admit(name, 'start', id);
  }
  const methods: Methods = {
    async create(image, name, o) {
      await create(image, name, creation(o));
    },
    async launch(image, name, o) {
      const target = creation(o);
      await fence(name);
      const id = await create(image, name, target);
      await finish(name, id);
    },
    async start(name, o) {
      await admit(name, 'start', expected(o));
    },
    async resume(name, o) {
      await admit(name, 'resume', expected(o));
    },
    async restart(name, o) {
      const id = await admit(name, 'stop', expected(o));
      await finish(name, id);
    },
    async stop(name, o) {
      await write(name, 'stop', expected(o), { timeout: seconds(option(o, 'timeoutSeconds')) });
    },
    async forceStop(name, o) {
      await write(name, 'forceStop', expected(o), forceOptions(o));
    },
    async pause(name, o) {
      await write(name, 'pause', expected(o));
    },
    async remove(name, o) {
      await write(name, 'remove', expected(o));
    },
    async forceRemove(name, o) {
      await write(name, 'forceRemove', expected(o), forceOptions(o));
    },
  };
  return {
    ...scope,
    create: mutation('create', methods.create),
    launch: mutation('launch', methods.launch),
    start: mutation('start', methods.start),
    restart: mutation('restart', methods.restart),
    resume: mutation('resume', methods.resume),
    stop: mutation('stop', methods.stop),
    pause: mutation('pause', methods.pause),
    forceStop: mutation('forceStop', methods.forceStop),
    remove: mutation('remove', methods.remove),
    forceRemove: mutation('forceRemove', methods.forceRemove),
  };
}
