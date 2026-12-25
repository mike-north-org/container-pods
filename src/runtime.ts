/** Coordinates collector delivery with state retained after a call returns or across an
 * await bounded by configured capacities. Transient per-call work is excluded.
 * A caller's transport chunk may remain referenced until decoded,
 * then is released. Queued identities are unique across connections;
 * the current timeline's frontier suppresses replay. Delivery is not exactly once:
 * consumers deduplicate using report provenance, and health counts overflow drops.
 * Admitted readers receive reports before queueing or overflow. */
import { WireDecoder } from './wire.js';

/** Bound diagnostic text independently of arbitrary caller-owned failures. */
function summarizeError(error: unknown): { name: string; message: string } {
  try {
    const name = error instanceof Error ? error.name : undefined;
    const message = error instanceof Error ? error.message : undefined;
    // Copy the prefix so a sliced string cannot retain a much larger backing string.
    const copy = (value: string): string =>
      Buffer.from(String.prototype.slice.call(value, 0, 1024)).toString();
    return Object.freeze({
      name: copy(typeof name === 'string' ? name : 'Error'),
      message: copy(typeof message === 'string' ? message : 'Unknown error'),
    });
  } catch {
    return Object.freeze({ name: 'Error', message: 'Unknown error' });
  }
}

type Series = Extract<ReturnType<WireDecoder['write']>[number], { kind: 'schema' }>['series'];

/** One series reading with its schema and exact integer representation. @beta */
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

/** A collector sample for one subject. @beta */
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

/** A stream supplied by the caller, including an operation to release it. @beta */
export interface CollectorConnection extends AsyncIterable<Uint8Array> {
  /** Release the transport and unblock any pending read. */
  close(): void | Promise<void>;
}

/** Inputs required to connect and bound delivery. @beta */
export interface NodeRuntimeOptions {
  /** Open a collector connection and transmit the supplied request. Remove signal listeners when work settles; listeners must not throw or return rejected promises. */
  readonly connect: (
    request: Uint8Array,
    signal: AbortSignal,
    registerCleanup: RegisterCleanup,
  ) => Promise<CollectorConnection>;
  /** Maximum queued reports and pending reads, each separately. */
  readonly capacity: number;
  /** Wait before reconnecting; resolve promptly on abort and remove listeners when settled. Signal listeners must not throw or return rejected promises. */
  readonly delay: (signal: AbortSignal, registerCleanup: RegisterCleanup) => Promise<void>;
}

/** Protocol observations independent of subject sample reports. @beta */
export type RuntimeEvent =
  | {
      /** A collector generation was observed. */
      readonly kind: 'timeline';
      /** Previous collector generation, if known. */
      readonly previous: string | null;
      /** Newly observed collector generation. */
      readonly timeline: string;
    }
  | {
      /** A retained sequence interval is missing. */
      readonly kind: 'gap';
      /** Generation containing the missing interval. */
      readonly timeline: string;
      /** First missing sequence. */
      readonly first: string;
      /** Last missing sequence. */
      readonly last: string;
    }
  | {
      /** The collector stream ended. */
      readonly kind: 'end';
      /** Generation whose stream ended. */
      readonly timeline: string;
      /** Collector-reported reason the stream ended. */
      readonly reason: 'timeline-changed' | 'evicted' | 'shutdown';
    };

/** Register one awaitable cancellation action for a connection or delay attempt. @beta */
export type RegisterCleanup = (cleanup: () => void | Promise<void>) => void;

/** The runtime has stopped and cannot accept another read. @beta */
export class RuntimeStoppedError extends Error {
  /** Report that the runtime no longer accepts reads. */
  constructor() {
    super('Runtime stopped');
    this.name = 'RuntimeStoppedError';
  }
}

/** A caller-selected admission bound has been reached. @beta */
export class RuntimeCapacityError extends Error {
  /** Report that the caller-selected admission bound was reached. */
  constructor() {
    super('Runtime capacity reached');
    this.name = 'RuntimeCapacityError';
  }
}

/** Observations about the connection and runtime lifetime. @beta */
export interface RuntimeHealth {
  /** Most recent protocol events, retained up to the caller-selected capacity. */
  readonly events: readonly RuntimeEvent[];
  /** Protocol events evicted from the health history. */
  readonly eventDrops: number;
  /** Node reachability is unknown because the runtime does not probe the node. */
  readonly nodeReachable: boolean | null;
  /** Whether the runtime is still running. */
  readonly running: boolean;
  /** Whether a collector connection is currently open. */
  readonly connected: boolean;
  /** Total reports discarded because the queue was full. */
  readonly drops: number;
  /** Bounded name and message summary of the most recently observed failure, if any. */
  readonly lastError: unknown;
}

/** Construct a runtime around caller-supplied mechanisms. @beta */
export function createNodeRuntime(options: NodeRuntimeOptions) {
  if (!Number.isSafeInteger(options.capacity) || options.capacity < 1) {
    throw new RangeError('capacity must be a positive integer');
  }
  const capacity = options.capacity;
  const abort = new AbortController();
  // The signal may change while an awaited caller operation is in flight.
  const stopped = (): boolean => abort.signal.aborted;
  // Each caller seam owns only the signal for the work currently in flight.
  const cancellationScope = () => {
    const controller = new AbortController();
    let cleanup: (() => void | Promise<void>) | undefined;
    let cleanupDone = Promise.resolve();
    let cleanupStarted = false;
    // Registration can race cancellation; run the action once in either order.
    const runCleanup = (): void => {
      if (!cleanup || cleanupStarted) return;
      cleanupStarted = true;
      cleanupDone = Promise.resolve()
        .then(cleanup)
        .catch((error: unknown) => {
          lastError = summarizeError(error);
        });
    };
    const cancel = (): void => {
      controller.abort();
      runCleanup();
    };
    if (stopped()) cancel();
    else abort.signal.addEventListener('abort', cancel, { once: true });
    return {
      signal: controller.signal,
      register: (action: () => void | Promise<void>): void => {
        if (cleanup) throw new Error('cleanup already registered');
        cleanup = action;
        if (controller.signal.aborted) runCleanup();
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
  const events: RuntimeEvent[] = [];
  let eventDrops = 0;
  // Keep protocol observations bounded independently of the report queue.
  const notifyEvent = (event: RuntimeEvent): void => {
    if (events.length === capacity) {
      events.shift();
      eventDrops++;
    }
    events.push(Object.freeze(event));
  };
  let drops = 0;
  let closing: Promise<void> = Promise.resolve();
  const closeConnection = (): Promise<void> => {
    const current = connection;
    connection = undefined;
    if (!current) return closing;
    connected = false;
    try {
      closing = Promise.resolve(current.close()).catch((error: unknown) => {
        lastError = summarizeError(error);
      });
    } catch (error) {
      lastError = summarizeError(error);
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
  // Furthest accepted report, independent of returned objects and queue retention.
  let frontier: { timeline: string; seq: string; subject: string } | null = null;
  const pending = new Set<{
    resolve: (report: IteratorResult<RuntimeReport, void>) => void;
    reject: (reason: Error) => void;
    owner: object;
  }>();
  const queue: Entry[] = [];
  // Only retained identities need membership; removal accompanies every dequeue or eviction.
  const queued = new Set<string>();
  const identity = (report: RuntimeReport): string =>
    JSON.stringify([report.timeline, report.subject, report.seq]);
  const deliver = (entry: Entry): void => {
    const key = identity(entry.report);
    if (queued.has(key)) return;
    frontier = {
      timeline: entry.report.timeline,
      seq: entry.report.seq,
      subject: entry.report.subject,
    };
    const waiter = pending.values().next().value;
    if (waiter) {
      pending.delete(waiter);
      delivered = entry.position;
      waiter.resolve({ value: entry.report, done: false });
    } else {
      if (queue.length >= capacity) {
        const evicted = queue.shift();
        if (evicted) queued.delete(identity(evicted.report));
        drops++;
      }
      queue.push(entry);
      queued.add(key);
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
                const subjects = [...new Set(series.map((row) => row.subject))];
                const subjectOrder = new Map(subjects.map((subject, index) => [subject, index]));
                for (const subject of subjects) {
                  if (
                    request &&
                    timeline === request.timeline &&
                    BigInt(frame.seq) <= BigInt(request.seq)
                  )
                    continue;
                  if (replay) {
                    const beforeBoundary = (entry: typeof frontier): boolean => {
                      if (!entry || entry.timeline !== timeline) return false;
                      const delta = BigInt(frame.seq) - BigInt(entry.seq);
                      if (delta !== 0n) return delta < 0n;
                      return (
                        (subjectOrder.get(subject) ?? -1) <= (subjectOrder.get(entry.subject) ?? -1)
                      );
                    };
                    if (beforeBoundary(frontier)) continue;
                  }
                  const subjectValues = series.flatMap((row, i) => {
                    const value = values[i];
                    return row.subject === subject && value
                      ? [
                          Object.freeze({
                            id: row.id,
                            subject: row.subject,
                            field: row.field,
                            kind: row.kind,
                            unit: row.unit,
                            scale: row.scale,
                            ...value,
                          }),
                        ]
                      : [];
                  });
                  deliver({
                    report: Object.freeze({
                      subject,
                      timeline,
                      seq: frame.seq,
                      replay,
                      complete: subjectValues.every((value) => value.raw !== null),
                      time: time.toString(),
                      values: Object.freeze(subjectValues),
                    }),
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
        const iterator = connection[Symbol.asyncIterator]();
        let completed = false;
        let reading = false;
        try {
          for (;;) {
            let chunk: Uint8Array = new Uint8Array(0);
            try {
              reading = true;
              let result: IteratorResult<Uint8Array> | undefined = await iterator.next();
              reading = false;
              if (result.done) {
                completed = true;
                break;
              }
              chunk = result.value;
              result = undefined;
              if (stopped()) break;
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
              // Drop the transport's backing storage before the fairness yield.
              chunk = new Uint8Array(0);
              if (terminal.ended) {
                void closeConnection();
                break;
              }
            } catch (error) {
              // Iterator cleanup may itself wait for transport closure.
              const summary = summarizeError(error);
              if (!stopped()) lastError = summary;
              chunk = new Uint8Array(0);
              void closeConnection();
              const failure = new Error(summary.message);
              failure.name = summary.name;
              throw failure;
            }
            // A transport may resolve successive reads without yielding to the host.
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (stopped()) break;
          }
        } finally {
          // A rejected next() exits before clearing reading; do not return into that iterator.
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
          if (!completed && !reading) await iterator.return?.();
        }
        if (!stopped()) decoder.finish();
      } catch (error) {
        if (!stopped()) lastError = summarizeError(error);
      } finally {
        connected = false;
        await closeConnection();
        await scope.dispose();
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
            if (!stopped()) lastError = summarizeError(error);
          } finally {
            await delayScope.dispose();
          }
        }
      }
    }
  };
  const running = run();
  let stopping: Promise<void> | undefined;
  /** Take one report while maintaining the delivered resume cursor. */
  function takeReport(owner: object): Promise<IteratorResult<RuntimeReport, void>> {
    if (abort.signal.aborted) return Promise.reject(new RuntimeStoppedError());
    const entry = queue.shift();
    if (entry) {
      queued.delete(identity(entry.report));
      delivered = entry.position;
      return Promise.resolve({ value: entry.report, done: false });
    }
    if (pending.size >= capacity) return Promise.reject(new RuntimeCapacityError());
    const read = new Promise<IteratorResult<RuntimeReport, void>>((resolve, reject) => {
      pending.add({ resolve, reject, owner });
    });
    void read.catch(() => {});
    return read;
  }
  return {
    /** Consume reports in delivery order without invoking caller code in the stream loop. */
    [Symbol.asyncIterator](): AsyncGenerator<RuntimeReport, void, unknown> {
      const owner = {};
      let ended = false;
      const end = (): void => {
        ended = true;
        for (const waiter of pending) {
          if (waiter.owner === owner) {
            pending.delete(waiter);
            waiter.resolve({ value: undefined, done: true });
          }
        }
      };
      return {
        next() {
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return takeReport(owner);
        },
        return() {
          end();
          return Promise.resolve({ value: undefined, done: true });
        },
        throw(error: unknown) {
          end();
          // Async iterator throw preserves the caller's rejection value.
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          return Promise.reject(error);
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    },
    /** Observe the runtime without probing the node; remains available after stop. */
    health(): RuntimeHealth {
      return {
        running: !abort.signal.aborted,
        connected,
        drops,
        lastError,
        nodeReachable: null,
        events: Object.freeze([...events]),
        eventDrops,
      };
    },
    /** Stop the loop and wait for its current operation to settle. */
    stop(): Promise<void> {
      if (stopping) return stopping;
      abort.abort();
      for (const waiter of pending) waiter.reject(new RuntimeStoppedError());
      pending.clear();
      queue.length = 0;
      queued.clear();
      delivered = null;
      frontier = null;
      const closed = closeConnection();
      stopping = Promise.all([running, closed]).then(() => {});
      return stopping;
    },
  };
}
