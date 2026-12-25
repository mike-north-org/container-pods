/** Admission callbacks run outside locks and never select a replacement. */
import { isDockerTemplate, type DockerTemplatePlan } from './template.js';
import type { DockerDriver, DockerDriverOptions } from '../docker-driver.js';
import { parseApplyResult, isApplyResultForRequest } from '../settings.js';
import {
  ambiguousHubImage,
  ambiguousImageMessage,
  imageSelector,
  matchesReportedImage,
} from './image-reference.js';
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
import {
  preEffectRefusal,
  structuredRefusal,
  observeExecutor,
  observeInput,
} from '../invocation-boundary.js';
import { dockerMutation } from './mutation.js';
import { markLibraryError } from '../error-ownership.js';

interface Options extends Scope {
  authorizeBinds?: DockerDriverOptions['authorizeBinds'];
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

type Methods = Pick<DockerDriver, 'createTemplate'> & {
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
function mutation<A extends unknown[], T>(name: string, perform: (...args: A) => Promise<T>) {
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
  const grants = Object.hasOwn(input, 'authorizeBinds')
    ? (option(input, 'authorizeBinds') as Options['authorizeBinds'])
    : undefined;
  /** Copy only explicit data properties. A grant never supplies an Engine option. */
  function bindGrants(name: string) {
    const list = grants ? observeInput(() => grants(name)) : [];
    check(Array.isArray(list) && !types.isProxy(list));
    return Array.from({ length: list.length }, (_, i) => {
      const item = option(list, String(i)),
        source = option(item, 'source'),
        target = option(item, 'target');
      const readonly = Object.hasOwn(item as object, 'readonly') ? option(item, 'readonly') : false;
      check(
        typeof source === 'string' && typeof target === 'string' && typeof readonly === 'boolean',
      );
      return { source, target, readonly };
    });
  }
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
    const binds = verb === 'start' || verb === 'resume' ? { bindGrants: bindGrants(name) } : {};
    const request = { ...base, ...binds, action: 'lifecycle', name, verb, expected: id, ...extra };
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
          if (
            receipt.reason === 'bind' &&
            (verb === 'start' || verb === 'resume' || verb === 'create')
          )
            throw preEffectRefusal(markLibraryError(new DockerUnsupportedError()));
          if (receipt.reason === 'pending-exec') throw Error('Pending Docker exec');
          if (receipt.reason === 'unsupported') {
            const cause = markLibraryError(new DockerUnsupportedError());
            // The locked template checks run before the sole publication POST.
            if (verb === 'create' && Object.hasOwn(extra, 'template'))
              throw preEffectRefusal(cause);
            throw cause;
          }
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
  async function create(
    image: string,
    name: string,
    { id, entries }: ReturnType<typeof creation>,
    template?: { mounts: DockerTemplatePlan['mounts'] } & Record<string, unknown>,
  ) {
    if (ambiguousHubImage(image))
      throw markLibraryError(new DockerUnsupportedError(ambiguousImageMessage));
    const selector = imageSelector(image);
    check(selector !== null);
    function checkBinds() {
      if (!template?.mounts.length) return;
      const approved = bindGrants(name);
      if (
        template.mounts.some(
          (m) =>
            !approved.some(
              (g) => g.source === m.source && g.target === m.target && g.readonly === m.readonly,
            ),
        )
      )
        throw markLibraryError(new DockerUnsupportedError());
    }
    checkBinds();
    // Pin the exact image inspected for inherited configuration before
    // dispatching a mutation. The writer repeats the check before POST.
    authorize(name);
    requireAuthority(grant, name, base.dockerd);
    check(typeof signal === 'string');
    const proof = await dispatch(connection, {
      ...base,
      action: 'image-budget',
      ...(template ? { template } : {}),
      verb: 'create',
      name,
      image,
      argv,
      signal,
      ...(cgroupParent === 'system.slice' ? { cgroupParent } : {}),
      ...(memorySwap === undefined ? {} : { memorySwap }),
      entries,
    });
    if (proof === 'unsupported') throw markLibraryError(new DockerUnsupportedError());
    if (proof === 'too-large')
      throw new RangeError('Docker configuration exceeds the response budget');
    const digest = option(proof, 'Id');
    check(typeof digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(digest));
    if (selector.kind === 'id') check(selector.canonical === digest);
    else {
      const aliases = option(proof, selector.kind === 'tag' ? 'RepoTags' : 'RepoDigests');
      check(
        Array.isArray(aliases) &&
          aliases.some((alias) => matchesReportedImage(alias, selector.canonical)),
      );
    }
    checkBinds();
    return write(name, 'create', id, {
      image: digest,
      ...(template ? { template } : {}),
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
    async createTemplate(plan: DockerTemplatePlan, name, o) {
      check(isDockerTemplate(plan));
      const target = creation(o);
      authorize(name);
      const unsupported = (): never => {
        throw markLibraryError(new DockerUnsupportedError());
      };
      if (plan.source.kind !== 'image') return unsupported();
      const change = plan.settings?.memoryMax;
      const memory = change?.action === 'set' ? change.value : undefined;
      if (
        memory !== undefined &&
        (memory < 6 * 1024 ** 2 ||
          memorySwap === undefined ||
          memorySwap === 'disabled' ||
          (typeof memorySwap === 'number' && memorySwap < memory) ||
          !cgroupParent)
      )
        unsupported();
      // Exact coverage rejects mixed requests before even an image lookup.
      const result = parseApplyResult(
        memory === undefined
          ? {}
          : {
              memoryMax: {
                status: 'configured-only',
                reason: 'Memory and swap verified on a stopped container',
              },
            },
      );
      check(result.ok);
      if (plan.settings && !isApplyResultForRequest(result.value, plan.settings)) unsupported();
      requireAuthority(grant, name, base.dockerd);
      await fence(name);
      const instanceId = await create(plan.source.image, name, target, {
        memory,
        env: plan.containerEnv,
        user: plan.containerUser,
        init: plan.init,
        mounts: plan.mounts,
      });
      return { instanceId, settings: result.value };
    },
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
    createTemplate: mutation('createTemplate', methods.createTemplate),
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
