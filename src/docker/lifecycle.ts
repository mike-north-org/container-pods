/** Admission callbacks run outside locks and never select a replacement. */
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
  bindScope,
  dockerScope,
  type Scope,
} from './scope.js';
import { dispatch, option } from './transport.js';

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
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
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
type Methods = Pick<
  PodDriver,
  | 'create'
  | 'launch'
  | 'start'
  | 'restart'
  | 'stop'
  | 'forceStop'
  | 'pause'
  | 'resume'
  | 'remove'
  | 'forceRemove'
>;
/** Compose lifecycle with the immutable scope used for observations. @internal */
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
    const result = await dispatch(connection, request);
    if (result === 'unsupported') throw new DockerUnsupportedError();
    if (
      id !== undefined &&
      typeof result === 'object' &&
      result !== null &&
      Object.hasOwn(result, 'replaced')
    ) {
      const actual = option(result, 'replaced');
      check(actual === null || typeof actual === 'string');
      throw new PodReplacedError(id, actual ?? undefined);
    }
    check(
      typeof result === 'string' &&
        /^[a-f0-9]{64}$/.test(result) &&
        (id === undefined || result === id),
    );
    return result;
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
    if (!identity) await fence(name);
    const actual = (await scope.get(name))?.instanceId;
    if (id !== undefined && actual !== id) throw new PodReplacedError(id, actual);
    check(actual);
    if (identity) await fence(name, actual);
    return write(name, verb, actual, { timeout });
  }
  return {
    ...scope,
    async create(image, name) {
      await create(image, name);
    },
    async launch(image, name) {
      await fence(name);
      const id = await create(image, name);
      await admit(name, 'start', id);
    },
    async start(name, o) {
      await admit(name, 'start', expected(o));
    },
    async resume(name, o) {
      await admit(name, 'resume', expected(o));
    },
    async restart(name, o) {
      const id = await admit(name, 'stop', expected(o));
      await admit(name, 'start', id);
    },
    async stop(name, o) {
      await write(name, 'stop', expected(o), { timeout: seconds(option(o, 'timeoutSeconds')) });
    },
    async forceStop(name, o) {
      await write(name, 'forceStop', expected(o));
    },
    async pause(name, o) {
      await write(name, 'pause', expected(o));
    },
    async remove(name, o) {
      await write(name, 'remove', expected(o));
    },
    async forceRemove(name, o) {
      await write(name, 'forceRemove', expected(o));
    },
  };
}
