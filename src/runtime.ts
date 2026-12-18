/** Coordinates a caller-owned collector connection and its lifetime. */
import { WireDecoder } from './wire.js';

type Series = Extract<ReturnType<WireDecoder['write']>[number], { kind: 'schema' }>['series'];

/** Driver operations exposed by the runtime; arbitrary commands and samples are excluded. */
const driverKeys = [
  'kind',
  'capabilities',
  'prepare',
  'apply',
  'export',
  'import',
  'list',
  'get',
  'pendingOperations',
  'addDiskDevice',
  'addTunDevice',
  'listDevices',
  'setEnvironment',
  'setMetadata',
  'launch',
  'create',
  'start',
  'restart',
  'pause',
  'resume',
  'remove',
  'forceRemove',
  'forceStop',
  'stop',
] as const;

/** The caller's driver restricted to lifecycle, configuration and inventory operations. */
export type RuntimeDriver<Driver> = Pick<
  Driver,
  Extract<keyof Driver, (typeof driverKeys)[number]>
>;

/** One series reading with its schema and exact integer representation. */
export interface RuntimeValue {
  /** Stable series identity within its lifetime. */
  readonly id: string;
  /** Collector-supplied subject label. */
  readonly subject: string;
  /** Collector-supplied field label. */
  readonly field: string;
  /** Counter or gauge semantics. */
  readonly kind: 'counter' | 'gauge';
  /** Unit after applying scale. */
  readonly unit: string;
  /** Divisor applied to the raw integer. */
  readonly scale: number;
  /** Exact decimal integer, or null when absent. */
  readonly raw: string | null;
  /** Scaled numeric value, or null when absent. */
  readonly value: number | null;
  /** Whether the preceding interval has a continuous baseline. */
  readonly intervalEligible: boolean;
}

/** A collector sample for one subject. */
export interface RuntimeReport {
  /** Subject label supplied to the collector. */
  readonly subject: string;
  /** Collector restart generation. */
  readonly timeline: string;
  /** Sequence in the generation. */
  readonly seq: string;
  /** True before the replay boundary. */
  readonly replay: boolean;
  /** Whether every series for this subject was present in the sample. */
  readonly complete: boolean;
  /** Observation time in milliseconds, reconstructed from the wall anchor and tick elapsed times. */
  readonly time: string;
  /** Series readings in schema order. */
  readonly values: readonly RuntimeValue[];
}

/** A stream supplied by the caller, including an operation to release it. */
export interface CollectorConnection extends AsyncIterable<Uint8Array> {
  /** Release the transport and unblock any pending read. */
  close(): void | Promise<void>;
}

/** Inputs required to connect and bound delivery. */
export interface NodeRuntimeOptions<Driver extends object = object> {
  /** Driver used for explicitly requested operations. */
  readonly driver: Driver;
  /** Open a collector connection and transmit the supplied request. Remove signal listeners when work settles; listeners must not throw or return rejected promises. */
  readonly connect: (
    request: Uint8Array,
    signal: AbortSignal,
    registerCleanup: RegisterCleanup,
  ) => Promise<CollectorConnection>;
  /** Maximum queued reports, pending reads, and in-flight driver operations, each separately. */
  readonly capacity: number;
  /** Wait before reconnecting; resolve promptly on abort and remove listeners when settled. Signal listeners must not throw or return rejected promises. */
  readonly delay: (signal: AbortSignal, registerCleanup: RegisterCleanup) => Promise<void>;
  /** Observe protocol events as they occur; callbacks must return promptly. */
  readonly onEvent?: (event: RuntimeEvent) => void | Promise<void>;
}

/** Protocol observations independent of subject sample reports. */
export type RuntimeEvent =
  | { readonly kind: 'timeline'; readonly previous: string | null; readonly timeline: string }
  | {
      readonly kind: 'gap';
      readonly timeline: string;
      readonly first: string;
      readonly last: string;
    }
  | {
      readonly kind: 'end';
      readonly timeline: string;
      readonly reason: 'timeline-changed' | 'evicted' | 'shutdown';
    };

/** Register one awaitable cancellation action for a connection or delay attempt. */
export type RegisterCleanup = (cleanup: () => void | Promise<void>) => void;

/** The runtime has stopped and cannot accept another read. */
export class RuntimeStoppedError extends Error {
  constructor() {
    super('Runtime stopped');
    this.name = 'RuntimeStoppedError';
  }
}

/** A caller-selected admission bound has been reached. */
export class RuntimeCapacityError extends Error {
  constructor() {
    super('Runtime capacity reached');
    this.name = 'RuntimeCapacityError';
  }
}

/** Observations about the connection and runtime lifetime. */
export interface RuntimeHealth {
  /** Last caller-supplied reachability observation; null means unknown. */
  readonly nodeReachable: boolean | null;
  /** Whether the runtime is still running. */
  readonly running: boolean;
  /** Whether a collector connection is currently open. */
  readonly connected: boolean;
  /** Total reports discarded because the queue was full. */
  readonly drops: number;
  /** Most recently observed failure, if any. */
  readonly lastError: unknown;
}

/** Construct a runtime around caller-supplied mechanisms. */
export function createNodeRuntime<Driver extends object>(options: NodeRuntimeOptions<Driver>) {
  if (!Number.isSafeInteger(options.capacity) || options.capacity < 1) {
    throw new RangeError('capacity must be a positive integer');
  }
  const capacity = options.capacity;
  const capability: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of driverKeys) {
    if (key in options.driver) {
      const value: unknown = Reflect.get(options.driver, key);
      capability[key] = typeof value === 'function' ? value.bind(options.driver) : value;
    }
  }
  const driver = Object.freeze(capability) as RuntimeDriver<Driver>;
  const abort = new AbortController();
  // The signal may change while an awaited caller operation is in flight.
  const stopped = (): boolean => abort.signal.aborted;
  // Each caller seam owns only the signal for the work currently in flight.
  const cancellationScope = () => {
    const controller = new AbortController();
    let cleanup: (() => void | Promise<void>) | undefined;
    let cleanupDone = Promise.resolve();
    const cancel = (): void => {
      controller.abort();
      if (cleanup)
        cleanupDone = Promise.resolve()
          .then(cleanup)
          .catch((error: unknown) => {
            lastError = error;
          });
    };
    if (stopped()) cancel();
    else abort.signal.addEventListener('abort', cancel, { once: true });
    return {
      signal: controller.signal,
      register: (action: () => void | Promise<void>): void => {
        if (cleanup) throw new Error('cleanup already registered');
        cleanup = action;
      },
      dispose: async (): Promise<void> => {
        abort.signal.removeEventListener('abort', cancel);
        await cleanupDone;
      },
    };
  };
  let connected = false;
  let connection: CollectorConnection | undefined;
  let lastError: unknown;
  let observedTimeline: string | null = null;
  // A stream has at most one hello, gap and end before it must close.
  const eventWork = new Set<Promise<void>>();
  const notifyEvent = (event: RuntimeEvent): void => {
    try {
      const result = options.onEvent?.(event);
      if (result) {
        const work = Promise.resolve(result).catch((error: unknown) => {
          lastError = error;
        });
        if (!stopped()) eventWork.add(work);
        void work.then(() => {
          eventWork.delete(work);
        });
      }
    } catch (error) {
      lastError = error;
    }
  };
  const waitForEvents = async (): Promise<void> => {
    if (!eventWork.size || stopped()) return;
    let cancel!: () => void;
    const aborted = new Promise<void>((resolve) => {
      cancel = resolve;
    });
    abort.signal.addEventListener('abort', cancel, { once: true });
    try {
      await Promise.race([Promise.all(eventWork), aborted]);
    } finally {
      abort.signal.removeEventListener('abort', cancel);
    }
  };
  let drops = 0;
  let nodeReachable: boolean | null = null;
  const inFlight = new Set<Promise<void>>();
  let closing: Promise<void> = Promise.resolve();
  const closeConnection = (): Promise<void> => {
    const current = connection;
    connection = undefined;
    if (!current) return closing;
    try {
      closing = Promise.resolve(current.close()).catch((error: unknown) => {
        lastError = error;
      });
    } catch (error) {
      lastError = error;
      closing = Promise.resolve();
    }
    return closing;
  };
  type Position = {
    timeline: string;
    seq: string;
    revision: string;
    series: Series;
    values: readonly (string | null)[];
    time: string;
  };
  type Entry = { report: RuntimeReport; position: Position };
  let delivered: Position | null = null;
  let lastDelivered: Entry | null = null;
  let discarded: Entry | null = null;
  const pending = new Set<{
    resolve: (report: RuntimeReport) => void;
    reject: (reason: Error) => void;
  }>();
  const queue: Entry[] = [];
  const deliver = (entry: Entry): void => {
    const waiter = pending.values().next().value;
    if (waiter) {
      pending.delete(waiter);
      delivered = entry.position;
      lastDelivered = entry;
      waiter.resolve(entry.report);
    } else {
      if (queue.length >= capacity) {
        discarded = queue.shift() ?? null;
        drops++;
      }
      queue.push(entry);
    }
  };
  const run = async (): Promise<void> => {
    while (!stopped()) {
      const scope = cancellationScope();
      try {
        const position: Position | null = delivered;
        const request = position && {
          timeline: position.timeline,
          seq: position.seq,
          revision: position.revision,
        };
        connection = await options.connect(
          new TextEncoder().encode(`${JSON.stringify(request)}\n`),
          scope.signal,
          scope.register,
        );
        if (stopped()) {
          await closeConnection();
          break;
        }
        connected = true;
        let sample:
          | {
              seq: string;
              values: readonly Pick<RuntimeValue, 'raw' | 'value' | 'intervalEligible'>[];
            }
          | undefined;
        let timeline = '';
        const terminal = { ended: false };
        let replay = true;
        let time = BigInt(position?.time ?? '0');
        let series: Series = position?.series ?? [];
        const decoder = new WireDecoder(
          { request, position },
          (value) => {
            sample = value;
          },
          (frame) => {
            if (stopped()) throw new RuntimeStoppedError();
            if (frame.kind === 'hello') {
              timeline = frame.timeline;
              if (timeline !== observedTimeline) {
                notifyEvent({ kind: 'timeline', previous: observedTimeline, timeline });
                observedTimeline = timeline;
              }
            }
            if (frame.kind === 'gap')
              notifyEvent({ kind: 'gap', timeline, first: frame.first, last: frame.last });
            if (frame.kind === 'end') notifyEvent({ kind: 'end', timeline, reason: frame.reason });
            if (stopped()) throw new RuntimeStoppedError();
            if (frame.kind === 'schema') series = frame.series;
            if (frame.kind === 'replay-end') replay = false;
            if (frame.kind === 'end') terminal.ended = true;
            if (frame.kind === 'checkpoint' || frame.kind === 'tick') {
              time =
                frame.kind === 'checkpoint' ? BigInt(frame.wall) : time + BigInt(frame.elapsed);
              if (sample) {
                const values = sample.values;
                for (const subject of new Set(series.map((row) => row.subject))) {
                  if (
                    request &&
                    timeline === request.timeline &&
                    BigInt(frame.seq) <= BigInt(request.seq)
                  )
                    continue;
                  if (replay) {
                    const beforeBoundary = (entry: Entry | null): boolean => {
                      if (!entry || entry.report.timeline !== timeline) return false;
                      const delta = BigInt(frame.seq) - BigInt(entry.report.seq);
                      if (delta !== 0n) return delta < 0n;
                      const subjects = [...new Set(series.map((row) => row.subject))];
                      return subjects.indexOf(subject) <= subjects.indexOf(entry.report.subject);
                    };
                    if (
                      beforeBoundary(lastDelivered) ||
                      beforeBoundary(discarded) ||
                      queue.some(
                        ({ report }) =>
                          report.timeline === timeline &&
                          report.seq === frame.seq &&
                          report.subject === subject,
                      )
                    )
                      continue;
                  }
                  const subjectValues = series.flatMap((row, i) => {
                    const value = values[i];
                    return row.subject === subject && value ? [{ ...row, ...value }] : [];
                  });
                  deliver({
                    report: {
                      subject,
                      timeline,
                      seq: frame.seq,
                      replay,
                      complete: subjectValues.every((value) => value.raw !== null),
                      time: time.toString(),
                      values: subjectValues,
                    },
                    position: {
                      timeline,
                      seq: frame.seq,
                      revision: frame.revision,
                      series,
                      values: values.map((value) => value.raw),
                      time: time.toString(),
                    },
                  });
                }
                sample = undefined;
              }
            }
          },
        );
        for await (const chunk of connection) {
          if (stopped()) break;
          try {
            // A frame cannot exceed this many bytes; yield between equally bounded
            // portions so a coalesced transport read cannot monopolize the host.
            const turnBytes = 65536 + 6;
            for (let offset = 0; offset < chunk.byteLength; offset += turnBytes) {
              if (stopped()) break;
              decoder.consume(chunk.subarray(offset, offset + turnBytes));
              if (offset + turnBytes < chunk.byteLength) {
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
            }
            if (terminal.ended) {
              void closeConnection();
              await waitForEvents();
              break;
            }
            await waitForEvents();
          } catch (error) {
            // Iterator cleanup may itself wait for transport closure.
            if (!stopped()) lastError = error;
            void closeConnection();
            throw error;
          }
          // A transport may resolve successive reads without yielding to the host.
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (!stopped()) decoder.finish();
      } catch (error) {
        if (!stopped()) lastError = error;
      } finally {
        connected = false;
        await closeConnection();
        await scope.dispose();
        await waitForEvents();
      }
      if (!stopped()) {
        let waited = false;
        while (!stopped() && !waited) {
          // Even a synchronous seam must yield to timers and other host work.
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (stopped()) break;
          const delayScope = cancellationScope();
          try {
            await options.delay(delayScope.signal, delayScope.register);
            waited = true;
          } catch (error) {
            if (!stopped()) lastError = error;
          } finally {
            await delayScope.dispose();
          }
        }
      }
    }
  };
  const running = run();
  let stopping: Promise<void> | undefined;
  /** Invoke an operation while accounting for its lifetime and failure. */
  function withDriver<T>(
    action: (driver: RuntimeDriver<Driver>) => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
    if (stopped()) return Promise.reject(new RuntimeStoppedError());
    if (inFlight.size >= capacity) return Promise.reject(new RuntimeCapacityError());
    const result = Promise.resolve()
      .then(() => action(driver))
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => {
          lastError = error;
          return { ok: false as const, error };
        },
      );
    const tracked = result.then(() => {});
    inFlight.add(tracked);
    void tracked.then(() => {
      inFlight.delete(tracked);
    });
    return result;
  }
  return {
    /** Invoke a caller-selected driver operation and report failures as observations. */
    withDriver,
    /** Record the result of a caller-selected reachability probe. */
    async observeReachability(probe: (driver: RuntimeDriver<Driver>) => Promise<boolean>) {
      const result = await withDriver(probe);
      nodeReachable = result.ok ? result.value : null;
      return result;
    },
    /** Wait for a report, or reject when the runtime stops. */
    next(): Promise<RuntimeReport> {
      if (abort.signal.aborted) return Promise.reject(new RuntimeStoppedError());
      const entry = queue.shift();
      if (entry) {
        delivered = entry.position;
        lastDelivered = entry;
        return Promise.resolve(entry.report);
      }
      if (pending.size >= capacity) return Promise.reject(new RuntimeCapacityError());
      const read = new Promise<RuntimeReport>((resolve, reject) => {
        pending.add({ resolve, reject });
      });
      // Observe shutdown rejection even if the caller awaits stop before awaiting the read.
      void read.catch(() => {});
      return read;
    },
    /** Observe the runtime without probing the node; remains available after stop. */
    health(): RuntimeHealth {
      return { running: !abort.signal.aborted, connected, drops, lastError, nodeReachable };
    },
    /** Stop the loop and wait for its current operation to settle. */
    stop(): Promise<void> {
      if (stopping) return stopping;
      abort.abort();
      for (const waiter of pending) waiter.reject(new RuntimeStoppedError());
      pending.clear();
      eventWork.clear();
      queue.length = 0;
      delivered = null;
      lastDelivered = null;
      discarded = null;
      const closed = closeConnection();
      stopping = Promise.all([running, closed, ...inFlight]).then(() => {});
      return stopping;
    },
  };
}
