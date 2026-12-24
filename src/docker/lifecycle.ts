/** Admission callbacks run outside locks and never select a replacement. */
import { DockerMutationError } from './mutation.js';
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
  requireAuthority,
  DockerUnsupportedError,
  DockerIndeterminateError,
  bindScope,
  dockerScope,
  type Scope,
} from './scope.js';
import { dispatch, option, DockerTransportError } from './transport.js';

interface Options extends Scope {
  /** Preserve image defaults or replace both command vectors. */
  command: 'image' | readonly string[];
  /** Graceful signal persisted with the container. */
  stopSignal: 'TERM' | 'INT' | 'HUP' | 'QUIT' | 'USR1' | 'USR2';
  /** Grace period for restart. */
  timeoutSeconds: number;
  /** Legacy admission before any executor call. */
  canStart: (name: string) => boolean | Promise<boolean>;
  /** Opt into observation before admission. */
  canStartIdentity?: (pod: PodStartIdentity) => boolean | Promise<boolean>;
}
function check(ok: unknown): asserts ok {
  if (!ok) throw TypeError('Invalid Docker lifecycle request');
}
function seconds(value: unknown) {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
  return value;
}
function expected(options?: PodIdentityOptions) {
  if (options === undefined) return undefined;
  check(typeof options === 'object' && !types.isProxy(options));
  if (!Object.hasOwn(options, 'expectedInstanceId')) {
    check(!('expectedInstanceId' in options));
    return undefined;
  }
  const id = option(options, 'expectedInstanceId');
  check(typeof id === 'string');
  return id;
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
type Methods = {
  forceStop: (name: string, o?: ForceOptions) => Promise<void>;
  forceRemove: (name: string, o?: ForceOptions) => Promise<void>;
} & Pick<
  PodDriver,
  'create' | 'launch' | 'start' | 'restart' | 'stop' | 'pause' | 'resume' | 'remove'
>;
function canonical(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}
/** Keep shared fence and replacement error identities for callers using instanceof. */
function mutation<A extends unknown[]>(perform: (...args: A) => Promise<void>) {
  return async (...args: A) => {
    try {
      await perform(...args);
    } catch (error) {
      if (error instanceof DockerIndeterminateError)
        throw Object.assign(new DockerIndeterminateError(error.message, { cause: error }), {
          outcome: 'indeterminate' as const,
        });
      if (error instanceof DockerMutationError) throw error;
      if (
        error instanceof PodReplacedError ||
        error instanceof StartRefusedError ||
        error instanceof DockerUnsupportedError
      ) {
        // Fences may throw frozen or shared errors. Only classify a fresh wrapper.
        const wrapper =
          error instanceof PodReplacedError
            ? new PodReplacedError(error.expectedInstanceId, error.actualInstanceId)
            : error instanceof StartRefusedError
              ? new StartRefusedError('')
              : new DockerUnsupportedError(error.message);
        throw Object.assign(wrapper, {
          message: error.message,
          cause: error,
          outcome: 'not-applied' as const,
        });
      }
      throw new DockerMutationError('not-applied', error);
    }
  };
}
/**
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
    const allowed: unknown = identity
      ? await identity(id === undefined ? { name } : { name, instanceId: id })
      : await legacy(name);
    if (allowed !== true) throw new StartRefusedError(name);
  }
  async function write(name: string, verb: string, id?: string, extra: object = {}) {
    authorize(name);
    requireAuthority(grant, name, base.dockerd);
    const request = { ...base, action: 'lifecycle', name, verb, expected: id, ...extra };
    const result = await dispatch(connection, request).catch((error: unknown) => {
      throw new DockerMutationError(
        error instanceof DockerTransportError ? 'indeterminate' : 'not-applied',
        error,
      );
    });
    // An invalid receipt provides no evidence about whether the write ran.
    if (typeof result === 'object' && result !== null && Object.hasOwn(result, 'phase')) {
      const receipt = result as Record<string, unknown>;
      const phase = receipt.phase;
      if (Object.keys(receipt).length !== 2)
        throw new DockerMutationError('indeterminate', new DockerTransportError());
      if (phase === 'verified' && canonical(receipt.id) && (id === undefined || receipt.id === id))
        return receipt.id;
      if (phase === 'preflight') {
        if (Object.hasOwn(receipt, 'replaced')) {
          const actual = receipt.replaced;
          if (id !== undefined && (actual === null || (canonical(actual) && actual !== id)))
            throw new PodReplacedError(id, actual ?? undefined);
        } else {
          if (receipt.reason === 'pending-exec')
            throw new DockerMutationError(
              'not-applied',
              Error('Pending Docker exec'),
              'pending-exec',
            );
          if (receipt.reason === 'unsupported') throw new DockerUnsupportedError();
          if (receipt.reason !== 'operation' && receipt.reason !== 'timeout')
            throw new DockerMutationError('indeterminate', new DockerTransportError());
          throw new DockerMutationError(
            'not-applied',
            Error('Docker lifecycle preflight rejected'),
          );
        }
      }
      if (phase === 'refused' && verb === 'start' && receipt.status === 304)
        throw new DockerMutationError('failed', Error('Engine reported already started'));
      if (phase === 'sent' || phase === 'acknowledged') {
        throw new DockerMutationError(
          'indeterminate',
          Error('Docker mutation ' + phase),
          receipt.reason === 'timeout' ? 'timeout' : 'operation',
        );
      }
    }
    throw new DockerMutationError('indeterminate', new DockerTransportError());
  }
  async function create(image: string, name: string) {
    check(
      typeof image === 'string' &&
        image.length <= 255 &&
        /^(?:sha256:[a-f0-9]{64}|(?:[a-z0-9]+(?:[._-][a-z0-9]+)*\/)*[a-z0-9]+(?:[._-][a-z0-9]+)*:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127})$/.test(
          image,
        ),
    );
    return write(name, 'create', undefined, { image, argv, signal });
  }
  async function admit(name: string, verb: string, id?: string) {
    authorize(name);
    if (!identity) {
      await fence(name);
      return write(name, verb, id, { timeout });
    }
    const observed = await dispatch(connection, { ...base, action: 'identity', name });
    check(observed === null || canonical(observed));
    const actual = observed ?? undefined;
    if (id !== undefined && actual !== id) throw new PodReplacedError(id, actual);
    check(actual);
    await fence(name, actual);
    return write(name, verb, actual, { timeout });
  }
  /** Once the first write succeeds, even a local refusal leaves a partial effect. */
  async function finish(name: string, id: string) {
    try {
      await admit(name, 'start', id);
    } catch (error) {
      throw new DockerMutationError('indeterminate', error);
    }
  }
  const methods: Methods = {
    async create(image, name) {
      await create(image, name);
    },
    async launch(image, name) {
      await fence(name);
      const id = await create(image, name);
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
    setMetadata: mutation(scope.setMetadata),
    create: mutation(methods.create),
    launch: mutation(methods.launch),
    start: mutation(methods.start),
    restart: mutation(methods.restart),
    resume: mutation(methods.resume),
    stop: mutation(methods.stop),
    pause: mutation(methods.pause),
    forceStop: mutation(methods.forceStop),
    remove: mutation(methods.remove),
    forceRemove: mutation(methods.forceRemove),
  };
}
