/** Coordinates a caller-owned collector connection and its lifetime. */
import { WireDecoder } from './wire.js';

type Series = Extract<ReturnType<WireDecoder['write']>[number], { kind: 'schema' }>['series'];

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
  /** Wall anchor in milliseconds. */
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
  /** Open a collector connection and transmit the supplied request. */
  readonly connect: (request: Uint8Array, signal: AbortSignal) => Promise<CollectorConnection>;
  /** Maximum number of queued reports. */
  readonly capacity: number;
  /** Wait before reconnecting; resolve promptly when the signal is aborted. */
  readonly delay: (signal: AbortSignal) => Promise<void>;
}

/** The runtime has stopped and cannot accept another read. */
export class RuntimeStoppedError extends Error {
  constructor() {
    super('Runtime stopped');
    this.name = 'RuntimeStoppedError';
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
  const abort = new AbortController();
  // The signal may change while an awaited caller operation is in flight.
  const stopped = (): boolean => abort.signal.aborted;
  let connected = false;
  let connection: CollectorConnection | undefined;
  let lastError: unknown;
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
      waiter.resolve(entry.report);
    } else {
      if (queue.length === options.capacity) {
        queue.shift();
        drops++;
      }
      queue.push(entry);
    }
  };
  const run = async (): Promise<void> => {
    while (!stopped()) {
      try {
        const position: Position | null = delivered;
        // Reports already queued remain available while the collector replays from the delivered cursor.
        const queuedAtConnect = new Set(
          queue.map(({ report }) => JSON.stringify([report.timeline, report.seq, report.subject])),
        );
        const request = position && {
          timeline: position.timeline,
          seq: position.seq,
          revision: position.revision,
        };
        connection = await options.connect(
          new TextEncoder().encode(`${JSON.stringify(request)}\n`),
          abort.signal,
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
        let replay = true;
        let time = BigInt(position?.time ?? '0');
        let series: Series = position?.series ?? [];
        const decoder = new WireDecoder(
          { request, position },
          (value) => {
            sample = value;
          },
          (frame) => {
            if (frame.kind === 'hello') timeline = frame.timeline;
            if (frame.kind === 'schema') series = frame.series;
            if (frame.kind === 'replay-end') replay = false;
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
                  if (replay && queuedAtConnect.has(JSON.stringify([timeline, frame.seq, subject])))
                    continue;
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
          decoder.write(chunk);
        }
        if (!stopped()) decoder.finish();
      } catch (error) {
        if (!stopped()) lastError = error;
      } finally {
        connected = false;
        await closeConnection();
      }
      if (!stopped()) {
        try {
          await options.delay(abort.signal);
        } catch (error) {
          if (!stopped()) lastError = error;
        }
      }
    }
  };
  const running = run();
  let stopping: Promise<void> | undefined;
  /** Invoke an operation while accounting for its lifetime and failure. */
  function withDriver<T>(
    action: (driver: Driver) => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
    if (stopped()) return Promise.reject(new RuntimeStoppedError());
    const result = Promise.resolve()
      .then(() => action(options.driver))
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
    async observeReachability(probe: (driver: Driver) => Promise<boolean>) {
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
        return Promise.resolve(entry.report);
      }
      return new Promise((resolve, reject) => {
        pending.add({ resolve, reject });
      });
    },
    /** Observe the runtime without probing the node. */
    health(): RuntimeHealth {
      return { running: !abort.signal.aborted, connected, drops, lastError, nodeReachable };
    },
    /** Stop the loop and wait for its current operation to settle. */
    stop(): Promise<void> {
      if (stopping) return stopping;
      abort.abort();
      for (const waiter of pending) waiter.reject(new RuntimeStoppedError());
      pending.clear();
      const closed = closeConnection();
      stopping = Promise.all([running, closed, ...inFlight]).then(() => {});
      return stopping;
    },
  };
}
