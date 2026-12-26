/** Decode bounded ASCII records from the updater supervisor's reserved stdout. */
import type { ExecResult } from '../exec.js';
import { parseProviderJson } from '../mutation-error.js';

/** Acknowledgements describe guest work independently of transport exit status. @internal */
export type GuestUpdateFrame =
  | { readonly kind: 'stdout' | 'stderr'; readonly index: number; readonly bytes: Buffer }
  | {
      readonly kind: 'result';
      readonly index: number;
      readonly status:
        | 'changed'
        | 'changed-with-cleanup-failure'
        | 'already-satisfied'
        | 'completed'
        | 'precondition-failed'
        | 'indeterminate'
        | 'failed';
      readonly reason?: string;
      readonly exit?: Pick<ExecResult, 'exitCode' | 'signal'>;
      readonly outputTruncated?: true;
    }
  | { readonly kind: 'lock'; readonly status: 'lock-busy' | 'failed' }
  | { readonly kind: 'done' };

// A 16 KiB read from a child fits in one base64 record with space for the header.
const maxRecord = 32 * 1024;

/** Reject malformed records without interpreting any payload as control data. */
function decode(line: Buffer): GuestUpdateFrame {
  const value = parseProviderJson(line.toString('utf8'));
  if (!Array.isArray(value)) throw new Error('Invalid guest update record');
  const [kind, index, data, detail, signal, truncated] = value as unknown[];
  if (kind === 'done' && value.length === 1) return { kind };
  if (kind === 'lock' && value.length === 2 && (index === 'lock-busy' || index === 'failed')) {
    return { kind, status: index };
  }
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
    throw new Error('Invalid guest update step index');
  }
  if ((kind === 'stdout' || kind === 'stderr') && typeof data === 'string' && value.length === 3) {
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > 0 && bytes.toString('base64') === data) return { kind, index, bytes };
  }
  if (kind === 'result') {
    if (
      (data === 'changed' || data === 'already-satisfied' || data === 'completed') &&
      value.length === 3
    ) {
      return { kind, index, status: data };
    }
    if (
      (data === 'precondition-failed' ||
        data === 'indeterminate' ||
        data === 'failed' ||
        data === 'changed-with-cleanup-failure') &&
      typeof detail === 'string' &&
      value.length === 4
    ) {
      return { kind, index, status: data, reason: detail };
    }
    if (
      (data === 'completed' || data === 'failed') &&
      (value.length === 5 || (value.length === 6 && truncated === true))
    ) {
      if (
        typeof detail === 'number' &&
        Number.isInteger(detail) &&
        detail >= 0 &&
        detail <= 255 &&
        signal === null
      ) {
        if ((detail === 0) === (data === 'completed')) {
          return {
            kind,
            index,
            status: data,
            exit: { exitCode: detail, signal },
            ...(truncated === true ? { outputTruncated: true as const } : {}),
          };
        }
      }
      if (
        data === 'failed' &&
        detail === null &&
        (signal === null || (typeof signal === 'string' && /^SIG[A-Z0-9]+$/.test(signal)))
      ) {
        return {
          kind,
          index,
          status: data,
          exit: { exitCode: null, signal: signal as NodeJS.Signals | null },
          ...(truncated === true ? { outputTruncated: true as const } : {}),
        };
      }
    }
  }
  throw new Error('Invalid guest update record');
}

/** Incremental framing preserves complete records when a later record is lost. @internal */
export class GuestUpdateFrames {
  private readonly pending = Buffer.allocUnsafe(maxRecord);
  private length = 0;

  /** Yield records in wire order so callers can await delivery before decoding more. */
  *push(bytes: Uint8Array): IterableIterator<GuestUpdateFrame> {
    for (let offset = 0; offset < bytes.length;) {
      const end = bytes.indexOf(10, offset);
      const part = bytes.subarray(offset, end === -1 ? bytes.length : end);
      if (this.length + part.length > maxRecord) throw new Error('Oversized guest update record');
      this.pending.set(part, this.length);
      this.length += part.length;
      if (end === -1) return;
      const frame = decode(this.pending.subarray(0, this.length));
      this.length = 0;
      offset = end + 1;
      yield frame;
    }
  }

  /** A clean transport end cannot acknowledge a partial final record. */
  finish(): void {
    if (this.length !== 0) throw new Error('Incomplete guest update record');
  }
}
