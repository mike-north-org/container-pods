/** Capture the observations needed to diagnose a failed streaming handshake. */
export class StreamDiagnostics {
  private readonly chunks: { channel: string; ms: number; decoded: string; bytes: number[] }[] = [];
  private firstOutputMs: number | null = null;
  private releaseStartedMs: number | null = null;
  private releaseFinishedMs: number | null = null;
  private release: { exitCode: number | null; signal: string | null } | null = null;
  private termination: { exitCode: number | null; signal: string | null; ms: number } | null = null;

  /** Times are relative to the start of the guest command. */
  constructor(private readonly start: number) {}

  /** Preserve the original bytes as well as a readable decoding of each delivery. */
  chunk(channel: string, bytes: Uint8Array, now: number): void {
    const ms = now - this.start;
    this.firstOutputMs ??= ms;
    this.chunks.push({
      channel,
      ms,
      decoded: Buffer.from(bytes).toString('utf8'),
      bytes: [...bytes],
    });
  }

  /** Record both ends of the independent release command. */
  releaseStarted(now: number): void {
    this.releaseStartedMs = now - this.start;
  }
  releaseFinished(now: number, result: { exitCode: number | null; signal: string | null }): void {
    this.releaseFinishedMs = now - this.start;
    this.release = result;
  }
  /** A null termination means the streaming transport had not settled. */
  finished(result: { exitCode: number | null; signal: string | null }, now: number): void {
    this.termination = { ...result, ms: now - this.start };
  }
  /** Serialize pending observations explicitly so absence is visible. */
  report(): string {
    return JSON.stringify({
      chunks: this.chunks,
      firstOutputMs: this.firstOutputMs,
      releaseStartedMs: this.releaseStartedMs,
      releaseFinishedMs: this.releaseFinishedMs,
      release: this.release,
      termination: this.termination,
    });
  }
}
