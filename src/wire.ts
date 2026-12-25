/** Collector wire codec. Integer values use decimal strings to preserve precision. */

const kinds = ['hello', 'schema', 'checkpoint', 'tick', 'replay-end', 'gap', 'end'] as const;
const reasons = ['timeline-changed', 'evicted', 'shutdown'] as const;
const openings = ['cold', 'warm'] as const;
const maxPayload = 64 * 1024;
const maxRequest = 256;
const u64Max = (1n << 64n) - 1n;
const i64Min = -(1n << 63n);
const i64Max = -i64Min - 1n;

/** A schema row defines the interpretation and position of one value. @beta */
export interface ISeries {
  /** Identity of this series within its lifetime. */
  readonly id: string;
  /** Collector-supplied subject label. */
  readonly subject: string;
  /** Collector-supplied field label. */
  readonly field: string;
  /** Whether the value accumulates or is a gauge. */
  readonly kind: 'counter' | 'gauge';
  /** Unit of the scaled value. */
  readonly unit: string;
  /** Divisor applied to the raw integer. */
  readonly scale: number;
}

/** A sample uses null for an absent value and a string for every present integer. @beta */
export type Values = readonly (string | null)[];

/** Decoded payloads retain tick differences and checkpoint bit positions on the wire. @beta */
export type IFrame =
  | {
      /** Identifies the opening frame. */
      kind: 'hello';
      /** Collector host identity. */
      host: string;
      /** Collector generation. */
      timeline: string;
      /** Oldest retained sequence. */
      oldest: string;
      /** Newest retained sequence. */
      newest: string;
      /** Baseline selected for this stream. */
      opening: 'cold' | 'warm';
    }
  | {
      /** Identifies a schema definition. */
      kind: 'schema';
      /** Revision identifying this schema. */
      revision: string;
      /** Series in wire value order. */
      series: readonly ISeries[];
    }
  | {
      /** Identifies an absolute baseline. */
      kind: 'checkpoint';
      /** Schema revision used for these values. */
      revision: string;
      /** Sequence represented by the checkpoint. */
      seq: string;
      /** Wall clock anchor in milliseconds. */
      wall: string;
      /** Boot-relative clock anchor in milliseconds. */
      boot: string;
      /** Per-series continuity breaks in schema order. */
      breaks: readonly boolean[];
      /** Absolute values in schema order. */
      values: Values;
    }
  | {
      /** Identifies an incremental sample. */
      kind: 'tick';
      /** Schema revision used for the tick. */
      revision: string;
      /** Sequence represented by the tick. */
      seq: string;
      /** Elapsed boot time in milliseconds carried by the tick. */
      elapsed: string;
      /** Wire values in schema order. */
      values: Values;
    }
  | {
      /** Identifies the end of retained replay. */
      kind: 'replay-end';
      /** Sequence at the replay boundary. */
      seq: string;
    }
  | {
      /** Identifies a missing sequence range. */
      kind: 'gap';
      /** First missing sequence. */
      first: string;
      /** Last missing sequence. */
      last: string;
    }
  | {
      /** Identifies stream termination. */
      kind: 'end';
      /** Collector-reported termination reason. */
      reason: 'timeline-changed' | 'evicted' | 'shutdown';
    };

/** The reader's last applied cursor, which may have been evicted or be on another timeline. @beta */
export interface IRequest {
  /** Collector generation of the cursor. */
  readonly timeline: string;
  /** Schema revision at the cursor. */
  readonly revision: string;
  /** Sequence last applied by the reader. */
  readonly seq: string;
}

/** The baseline the reader holds when it sends its request. @beta */
export interface IPosition extends IRequest {
  /** Reader's retained schema baseline. */
  readonly series: unknown;
  /** Reader's retained values in schema order. */
  readonly values: Values;
}

/** The reader's state before the collector selects an opening. @beta */
export interface IOpening {
  /** Requested cursor, or null for a cold request. */
  readonly request: IRequest | null;
  /** Retained baseline, or null when unavailable. */
  readonly position: IPosition | null;
}

/** The applied sample in schema order, with raw integers retained for exact comparison. @beta */
export interface IDecodedSample {
  /** Sequence associated with this sample. */
  readonly seq: string;
  /** Decoded values in schema order. */
  readonly values: readonly {
    /** Exact decimal integer, or null if absent. */
    readonly raw: string | null;
    /** Scaled numeric value, or null if absent. */
    readonly value: number | null;
    /** Whether a continuous previous baseline is available. */
    readonly intervalEligible: boolean;
  }[];
}

/** Assert protocol invariants before a frame can affect the reader's baseline. */
function requireWire(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

/** Decode a canonical request of at most 256 bytes through its first LF. @beta */
export function decodeRequestLine(chunks: Iterable<Buffer>): IRequest | null {
  const bytes = Buffer.alloc(maxRequest);
  let used = 0;
  for (const chunk of chunks) {
    const prefix = chunk.subarray(0, maxRequest - used);
    const lf = prefix.indexOf(0x0a);
    const length = lf === -1 ? prefix.length : lf + 1;
    prefix.copy(bytes, used, 0, length);
    used += length;
    if (lf !== -1) {
      return parseRequest(bytes.subarray(0, used - 1));
    }
    requireWire(used < maxRequest, 'oversized request line');
  }
  throw new Error('unterminated request line');
}

/** The same unescaped ASCII timeline fits in both hello and a request cursor. */
function isTimeline(value: string): boolean {
  return value.length >= 1 && value.length <= 64 && !/[^A-Za-z0-9._-]/u.test(value);
}

/** Decode the compact JSON form without coercing or rounding cursor integers. */
function parseRequest(bytes: Buffer): IRequest | null {
  let line: string;
  try {
    line = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('invalid request UTF-8');
  }
  if (line === 'null') {
    return null;
  }
  const match =
    /^\{"timeline":"([^"\\]*)","seq":"(0|[1-9][0-9]*)","revision":"(0|[1-9][0-9]*)"\}$/u.exec(line);
  const [, timeline, seq, revision] = match ?? [];
  requireWire(
    match?.[0] === line && timeline !== undefined && seq && revision,
    'malformed request',
  );
  requireWire(isTimeline(timeline), 'invalid request timeline');
  requireWire(BigInt(seq) <= u64Max && BigInt(revision) <= u64Max, 'request u64 overflow');
  return { timeline, seq, revision };
}

/** Validate schema JSON before using its types to interpret a sample. */
function isSeries(row: unknown): row is ISeries {
  return (
    typeof row === 'object' &&
    row !== null &&
    'id' in row &&
    typeof row.id === 'string' &&
    'subject' in row &&
    typeof row.subject === 'string' &&
    'field' in row &&
    typeof row.field === 'string' &&
    'kind' in row &&
    (row.kind === 'counter' || row.kind === 'gauge') &&
    'unit' in row &&
    typeof row.unit === 'string' &&
    'scale' in row &&
    typeof row.scale === 'number' &&
    Number.isSafeInteger(row.scale) &&
    row.scale !== 0
  );
}

/** Series identifiers match lifetimes across revisions, independent of bitmap order. */
function parseSeries(rows: unknown): readonly ISeries[] {
  requireWire(Array.isArray(rows) && rows.every(isSeries), 'invalid schema');
  requireWire(new Set(rows.map((row) => row.id)).size === rows.length, 'duplicate series');
  return rows;
}

/** Check the mathematical integer represented by a JSON number before IEEE-754 rounding. */
function integerToken(token: string): boolean {
  const match = /^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(token);
  if (!match) return false;
  const fraction = match[2] ?? '';
  const exponent = Number(match[3] ?? '0');
  const digits = (match[1] ?? '') + fraction;
  const fractionalDigits = fraction.length - exponent;
  return (
    fractionalDigits <= 0 ||
    (fractionalDigits <= digits.length && /^0*$/u.test(digits.slice(-fractionalDigits)))
  );
}

/** Preserve the exact scale token until its integer constraint has been checked. */
function parseSchema(json: string): readonly ISeries[] {
  const invalidScales = new WeakSet<object>();
  let value: unknown;
  try {
    value = JSON.parse(
      json,
      function (this: object, key: string, value: unknown, context?: { source?: string }) {
        if (key === 'scale' && typeof value === 'number') {
          if (context?.source === undefined || !integerToken(context.source))
            invalidScales.add(this);
        }
        return value;
      },
    );
  } catch (error) {
    throw Object.assign(new Error('Invalid schema JSON'), {
      providerDiagnostic: { text: json, error },
    });
  }
  const rows = parseSeries(value);
  requireWire(
    rows.every((row) => !invalidScales.has(row)),
    'invalid schema',
  );
  return rows;
}

/** Read one complete payload without borrowing bytes from the next frame. */
class Payload {
  private offset = 0;

  private readonly source: Buffer;
  constructor(source: Buffer) {
    this.source = source;
  }

  /** A bounded read keeps lengths and bitmaps within their frame. */
  take(length: number): Buffer {
    const end = this.offset + length;
    requireWire(end <= this.source.length, 'truncated payload');
    const bytes = this.source.subarray(this.offset, end);
    this.offset = end;
    return bytes;
  }

  /** Limit unsigned LEB128 to ten bytes and its tenth byte to one data bit. */
  uint(): string {
    let value = 0n;
    for (let shift = 0n; shift <= 63n; shift += 7n) {
      const byte = this.take(1).readUInt8();
      value |= BigInt(byte & 127) << shift;
      requireWire(value <= u64Max && (shift < 63n || byte <= 1), 'u64 overflow');
      if (byte < 128) {
        return value.toString();
      }
    }
    throw new Error('u64 overflow');
  }

  /** String and schema lengths count UTF-8 bytes. */
  string(): string {
    const bytes = this.take(Number(this.uint()));
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new Error('invalid frame UTF-8');
    }
  }

  /** A bitmap is interpreted against the series count from the active schema. */
  bitmap(count: number): readonly boolean[] {
    const bytes = this.take(Math.ceil(count / 8));
    const used = count % 8;
    requireWire(!used || bytes.readUInt8(bytes.length - 1) >> used === 0, 'nonzero bitmap padding');
    return Array.from(
      { length: count },
      (_, index) => (bytes.readUInt8(index >> 3) & (1 << (index % 8))) !== 0,
    );
  }

  /** Values are sparse, with absence represented in the bitmap alone. */
  values(series: readonly ISeries[], presence: readonly boolean[]): Values {
    return series.map((row, index) => {
      if (!presence[index]) {
        return null;
      }
      const raw = this.uint();
      if (row.kind === 'counter') {
        return raw;
      }
      const value = BigInt(raw);
      return ((value >> 1n) ^ -(value & 1n)).toString();
    });
  }

  /** Trailing payload bytes would make an interpretation ambiguous. */
  finish(): void {
    requireWire(this.offset === this.source.length, 'trailing payload');
  }
}

/** Apply ordering and delta rules independently of frame boundaries. */
class Stream {
  series: readonly ISeries[] = [];
  private phase: 'hello' | 'replay' | 'live' | 'ended' = 'hello';
  private pending: 'gap' | 'schema' | 'checkpoint' | null = null;
  private firstMissing: bigint | undefined;
  private revision: string | undefined;
  private cursor: string | undefined;
  private oldest: string | undefined;
  private newest: string | undefined;
  private base = new Map<string, string | null>();
  private hasSample = false;

  private readonly opening: IOpening;
  private readonly onSample: ((sample: IDecodedSample) => void) | undefined;
  constructor(opening: IOpening, onSample?: (sample: IDecodedSample) => void) {
    this.opening = opening;
    this.onSample = onSample;
  }

  /** Accept a frame only if it can extend the current opening, replay or live interval. */
  accept(frame: IFrame): void {
    requireWire(this.phase !== 'ended', 'frame after end');
    requireWire((this.phase === 'hello') === (frame.kind === 'hello'), 'hello order');
    requireWire(frame.kind !== 'gap' || this.pending === 'gap', 'gap order');
    // Replay can abort before an opening pair, and every started pair must finish.
    const replayAbort =
      this.phase === 'replay' && frame.kind === 'end' && this.pending !== 'checkpoint';
    requireWire(
      !this.pending || this.pending === frame.kind || replayAbort,
      'opening or schema order',
    );
    switch (frame.kind) {
      case 'hello': {
        requireWire(isTimeline(frame.timeline), 'invalid hello timeline');
        requireWire(BigInt(frame.oldest) <= BigInt(frame.newest), 'retained range');
        this.phase = 'replay';
        this.oldest = frame.oldest;
        this.newest = frame.newest;
        const { request, position } = this.opening;
        if (frame.opening === 'warm') {
          requireWire(
            position &&
              request?.timeline === position.timeline &&
              request.seq === position.seq &&
              request.revision === position.revision &&
              frame.timeline === position.timeline &&
              BigInt(position.seq) >= BigInt(frame.oldest) &&
              BigInt(position.seq) <= BigInt(frame.newest),
            'invalid warm position',
          );
          this.series = parseSeries(position.series);
          this.revision = position.revision;
          this.cursor = position.seq;
          this.hasSample = true;
          this.base = new Map(
            this.series.map((row, index) => [row.id, position.values[index] ?? null]),
          );
        } else {
          this.pending = 'schema';
          if (
            request?.timeline === frame.timeline &&
            BigInt(request.seq) + 1n < BigInt(frame.oldest)
          ) {
            this.firstMissing = BigInt(request.seq) + 1n;
            this.pending = 'gap';
          }
        }
        break;
      }
      case 'gap':
        requireWire(
          BigInt(frame.first) === this.firstMissing &&
            BigInt(frame.first) <= BigInt(frame.last) &&
            BigInt(frame.last) + 1n === BigInt(this.oldest ?? '0'),
          'gap range',
        );
        this.cursor = frame.last;
        this.pending = 'schema';
        break;
      case 'schema':
        this.series = frame.series;
        this.revision = frame.revision;
        this.pending = 'checkpoint';
        break;
      case 'checkpoint':
      case 'tick':
        this.sample(frame);
        break;
      case 'replay-end':
        requireWire(
          this.phase === 'replay' && this.cursor === frame.seq && this.newest === frame.seq,
          'replay cursor',
        );
        this.phase = 'live';
        break;
      case 'end':
        this.phase = 'ended';
        break;
    }
  }

  /** A checkpoint may start a lifetime. A tick only advances existing baselines. */
  private sample(frame: Extract<IFrame, { kind: 'checkpoint' | 'tick' }>): void {
    requireWire(frame.revision === this.revision, 'sample revision');
    requireWire(
      frame.values.length === this.series.length &&
        (frame.kind !== 'checkpoint' || frame.breaks.length === this.series.length),
      'sample bitmap width',
    );
    const next = this.cursor === undefined ? this.oldest : (BigInt(this.cursor) + 1n).toString();
    requireWire(frame.seq === next, 'sample sequence');
    requireWire(
      this.phase !== 'replay' || BigInt(frame.seq) <= BigInt(this.newest ?? '0'),
      'sample past replay boundary',
    );
    const updated = this.series.map((row, index): [string, string | null] => {
      const value = frame.values[index] ?? null;
      if (value === null) {
        return [row.id, null];
      }
      const previous = this.base.get(row.id);
      if (frame.kind === 'tick') {
        requireWire(previous != null, 'tick requires baseline');
        const absolute = BigInt(previous) + BigInt(value);
        requireWire(
          row.kind === 'counter' ? absolute <= u64Max : absolute >= i64Min && absolute <= i64Max,
          'tick overflow',
        );
        return [row.id, absolute.toString()];
      }
      if (this.hasSample && !frame.breaks[index]) {
        requireWire(previous != null, 'checkpoint requires break for new value');
        const delta = BigInt(value) - BigInt(previous);
        requireWire(
          row.kind === 'counter' ? delta >= 0n : delta >= i64Min && delta <= i64Max,
          'checkpoint requires break for discontinuity',
        );
      }
      return [row.id, value];
    });
    const previous = this.base;
    this.base = new Map(updated);
    this.hasSample = true;
    this.cursor = frame.seq;
    this.pending = null;
    this.onSample?.({
      seq: frame.seq,
      values: this.series.map((row, index) => {
        const raw = this.base.get(row.id) ?? null;
        return {
          raw,
          value: raw === null ? null : Number(raw) / row.scale,
          intervalEligible:
            raw !== null &&
            previous.get(row.id) != null &&
            (frame.kind === 'tick' || !frame.breaks[index]),
        };
      }),
    });
  }

  /** These fixtures supply finite streams and must end with no promised checkpoint outstanding. */
  finish(): void {
    requireWire(
      this.phase === 'ended' || (this.phase === 'live' && !this.pending),
      'incomplete stream',
    );
  }
}

/** Decode one payload using the schema in force before this frame arrives. */
function decodeFrame(kind: (typeof kinds)[number], p: Payload, series: readonly ISeries[]): IFrame {
  switch (kind) {
    case 'hello': {
      const host = p.string();
      const timeline = p.string();
      const oldest = p.uint();
      const newest = p.uint();
      const opening = openings[p.take(1).readUInt8()];
      requireWire(opening, 'unknown opening');
      return { kind, host, timeline, oldest, newest, opening };
    }
    case 'schema':
      return { kind, revision: p.uint(), series: parseSchema(p.string()) };
    case 'checkpoint': {
      const revision = p.uint();
      const seq = p.uint();
      const wall = p.uint();
      const boot = p.uint();
      const presence = p.bitmap(series.length);
      const breaks = p.bitmap(series.length);
      return { kind, revision, seq, wall, boot, breaks, values: p.values(series, presence) };
    }
    case 'tick': {
      const revision = p.uint();
      const seq = p.uint();
      const elapsed = p.uint();
      return { kind, revision, seq, elapsed, values: p.values(series, p.bitmap(series.length)) };
    }
    case 'replay-end':
      return { kind, seq: p.uint() };
    case 'gap':
      return { kind, first: p.uint(), last: p.uint() };
    case 'end': {
      const reason = reasons[p.take(1).readUInt8()];
      requireWire(reason, 'unknown end reason');
      return { kind, reason };
    }
  }
}

/** Decode complete frames from arbitrary reads, retaining protocol state across reads. @beta */
export class WireDecoder {
  private readonly state: Stream;
  private readonly onFrame: ((frame: IFrame) => void) | undefined;
  private pending: Buffer = Buffer.alloc(0);
  private staging: Buffer | undefined;
  private finished = false;
  private callbackRemaining = 0;
  private accepting = false;

  /** Construct a decoder with the cursor and baseline used in its request. */
  constructor(
    opening: IOpening,
    onSample?: (sample: IDecodedSample) => void,
    onFrame?: (frame: IFrame) => void,
  ) {
    this.state = new Stream(opening, onSample);
    this.onFrame = onFrame;
  }

  /** Accept arbitrary transport bytes and return the completed frames. */
  write(chunk: Uint8Array): IFrame[] {
    return this.consumeChunk(chunk, true);
  }

  /** Consume frames through the callback without retaining a result array. */
  consume(chunk: Uint8Array): void {
    this.consumeChunk(chunk, false);
  }

  /** Stage only an incomplete frame; complete frames borrow the current input briefly. */
  private consumeChunk(chunk: Uint8Array, collect: boolean): IFrame[] {
    requireWire(!this.finished, 'decoder finished');
    const frames: IFrame[] = [];
    const input = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let offset = 0;
    while (offset < input.length || this.pending.length >= 6) {
      if (this.pending.length > 0 || input.length - offset < 6) {
        this.staging ??= Buffer.allocUnsafe(maxPayload + 6);
        const target = this.pending.length < 6 ? 6 : 6 + this.pending.readUInt32LE(2);
        const take = Math.min(target - this.pending.length, input.length - offset);
        input.copy(this.staging, this.pending.length, offset, offset + take);
        this.pending = this.staging.subarray(0, this.pending.length + take);
        offset += take;
        if (this.pending.length < target) break;
      }
      const source = this.pending.length ? this.pending : input.subarray(offset);
      requireWire(source.readUInt8() === 1, 'unknown version');
      const kind = kinds[source.readUInt8(1) - 1];
      requireWire(kind, 'unknown kind');
      const length = source.readUInt32LE(2);
      requireWire(length <= maxPayload, 'oversized payload');
      if (source.length < 6 + length) {
        if (this.pending.length) continue;
        this.staging ??= Buffer.allocUnsafe(maxPayload + 6);
        source.copy(this.staging);
        this.pending = this.staging.subarray(0, source.length);
        offset = input.length;
        continue;
      }
      const payload = new Payload(source.subarray(6, 6 + length));
      const frame = decodeFrame(kind, payload, this.state.series);
      payload.finish();
      this.accepting = true;
      try {
        this.state.accept(frame);
      } finally {
        this.accepting = false;
      }
      if (collect) frames.push(frame);
      if (this.pending.length) this.pending = Buffer.alloc(0);
      else offset += 6 + length;
      this.callbackRemaining = input.length - offset;
      try {
        this.onFrame?.(frame);
      } finally {
        this.callbackRemaining = 0;
      }
    }
    return frames;
  }

  /** Validate the final boundary and reject further writes. */
  finish(): void {
    requireWire(!this.finished, 'decoder finished');
    requireWire(!this.accepting, 'cannot finish from sample callback');
    requireWire(this.pending.length === 0 && this.callbackRemaining === 0, 'truncated frame');
    this.state.finish();
    this.finished = true;
  }
}

/** Decode a finite stream through the incremental decoder. @beta */
export function decodeStream(
  chunks: Iterable<Buffer>,
  opening: IOpening,
  onSample?: (sample: IDecodedSample) => void,
): readonly IFrame[] {
  const decoder = new WireDecoder(opening, onSample);
  const frames: IFrame[] = [];
  for (const chunk of chunks) for (const frame of decoder.write(chunk)) frames.push(frame);
  decoder.finish();
  return frames;
}

/** Encode unsigned LEB128, with zigzag applied by the gauge writer. */
function uint(input: bigint | string | number): Buffer {
  let value = BigInt(input);
  requireWire(value >= 0n && value <= u64Max, 'u64 overflow');
  const bytes = [];
  while (value >= 128n) {
    bytes.push(Number(value & 127n) | 128);
    value >>= 7n;
  }
  bytes.push(Number(value));
  return Buffer.from(bytes);
}

/** Prefix arbitrary UTF-8 bytes by their encoded length. */
function string(value: string): Buffer {
  const bytes = Buffer.from(value);
  return Buffer.concat([uint(bytes.length), bytes]);
}

/** Set the least significant bit first and leave the final padding bits clear. */
function bitmap(bits: readonly boolean[]): Buffer {
  const bytes = Buffer.alloc(Math.ceil(bits.length / 8));
  bits.forEach((set, index) => {
    if (set) {
      const byte = index >> 3;
      bytes.writeUInt8(bytes.readUInt8(byte) | (1 << (index % 8)), byte);
    }
  });
  return bytes;
}

/** Encode values in presence order using the schema's signedness. */
function values(input: Values, series: readonly ISeries[]): Buffer[] {
  return series.flatMap((row, index) => {
    const value = input[index];
    if (value == null) {
      return [];
    }
    const raw = BigInt(value);
    return [uint(row.kind === 'counter' ? raw : (raw << 1n) ^ (raw >> 63n))];
  });
}

/** Field order here is the payload order, independent of the JSON frame shape. */
function encodeFrame(frame: IFrame, series: readonly ISeries[]): Buffer[] {
  switch (frame.kind) {
    case 'hello':
      return [
        string(frame.host),
        string(frame.timeline),
        uint(frame.oldest),
        uint(frame.newest),
        Buffer.from([openings.indexOf(frame.opening)]),
      ];
    case 'schema':
      return [uint(frame.revision), string(JSON.stringify(frame.series))];
    case 'checkpoint':
      return [
        uint(frame.revision),
        uint(frame.seq),
        uint(frame.wall),
        uint(frame.boot),
        bitmap(frame.values.map((value) => value !== null)),
        bitmap(frame.breaks),
        ...values(frame.values, series),
      ];
    case 'tick':
      return [
        uint(frame.revision),
        uint(frame.seq),
        uint(frame.elapsed),
        bitmap(frame.values.map((value) => value !== null)),
        ...values(frame.values, series),
      ];
    case 'replay-end':
      return [uint(frame.seq)];
    case 'gap':
      return [uint(frame.first), uint(frame.last)];
    case 'end':
      return [Buffer.from([reasons.indexOf(frame.reason)])];
  }
}

/** Encode a finite stream against the same semantic baseline used by a reader.
 * @internal
 */
export function encodeStream(frames: readonly IFrame[], opening: IOpening): Buffer {
  const state = new Stream(opening);
  const encoded = frames.map((frame) => {
    state.accept(frame);
    const payload = Buffer.concat(encodeFrame(frame, state.series));
    requireWire(payload.length <= maxPayload, 'oversized payload');
    const header = Buffer.from([1, kinds.indexOf(frame.kind) + 1, 0, 0, 0, 0]);
    header.writeUInt32LE(payload.length, 2);
    return Buffer.concat([header, payload]);
  });
  state.finish();
  return Buffer.concat(encoded);
}
