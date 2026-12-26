/** Define node command execution and collect local child-process results. */
import { spawn } from 'node:child_process';
import { constants } from 'node:os';

/**
 * One command to run on a node.
 *
 * The command runs directly, never through a shell, so arguments are passed
 * through as given.
 * @public
 */
export interface ExecRequest {
  /**
   * Program to run. A name without a slash is looked up on the child's
   * `PATH`: `env.PATH` when `env` is given, otherwise the host process's
   * `PATH`.
   */
  readonly command: string;
  /** Arguments, passed as given. */
  readonly args?: readonly string[] | undefined;
  /**
   * The child's whole environment. When given, it replaces the host
   * process's environment rather than adding to it, so include `PATH` if
   * the program or anything it runs needs one. When left out, the child
   * inherits the host process's environment, as Node's own `spawn` does.
   */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** Working directory. When left out, the host process's working directory. */
  readonly cwd?: string | undefined;
  /**
   * Bytes for the child's standard input, which is closed after they are
   * written. When left out, standard input is closed at once. Executors must
   * keep these bytes out of request diagnostics because they may contain secrets.
   */
  readonly stdin?: string | Uint8Array | undefined;
  /** Request original output bytes alongside the UTF-8 strings from executors that support byte capture. */
  readonly captureOutputBytes?: boolean | undefined;
  /**
   * Maximum combined captured output bytes. Executors must stop capture and
   * reject when it is exceeded, without retaining further output.
   */
  readonly maxCaptureBytes?: number | undefined;
  /** Maximum stderr bytes retained. Executors must drain and discard additional stderr. */
  readonly maxStderrBytes?: number | undefined;
  /**
   * Aborting sends `killSignal` to the child (or to its process group, see
   * `killProcessGroup`). The promise then rejects with the signal's reason
   * once it settles, even if the child had already exited on its own.
   */
  readonly signal?: AbortSignal | undefined;
  /**
   * Signal sent when `signal` aborts. Defaults to `SIGTERM`, matching
   * Node's own default. A child that ignores it keeps running and the
   * promise stays pending; pass `SIGKILL` if that is not acceptable.
   * An unknown signal name rejects the request before anything runs.
   */
  readonly killSignal?: NodeJS.Signals | undefined;
  /**
   * When true, the child starts in a new session and process group, and an
   * abort signals the whole group, so processes it started are signalled
   * too. Because it is a new session, the child has no controlling
   * terminal: terminal signals such as Ctrl-C and hang-up do not reach it,
   * and it cannot read `/dev/tty`. Nothing ends the group if the host
   * process dies; abort to end it. When false or left out, only the child
   * itself is signalled. Not supported on Windows, where the request
   * rejects before anything runs.
   */
  readonly killProcessGroup?: boolean | undefined;
}

/** What happened when a command ran to completion. @public */
export interface ExecResult {
  /** Exit code, or `null` when the child was ended by a signal. */
  readonly exitCode: number | null;
  /** The signal that ended the child, or `null` when it exited on its own. */
  readonly signal: NodeJS.Signals | null;
  /** Everything written to standard output, decoded as UTF-8. */
  readonly stdout: string;
  /** Everything written to standard error, decoded as UTF-8. */
  readonly stderr: string;
  /** Original stdout when the executor supports byte capture and it was requested. */
  readonly stdoutBytes?: Uint8Array | undefined;
  /** Original stderr when the executor supports byte capture and it was requested. */
  readonly stderrBytes?: Uint8Array | undefined;
}

/**
 * Runs a command and reports how it ended.
 *
 * A non-zero exit status is a result, not an error: the promise resolves
 * and the caller decides what the status means. The promise rejects only
 * when the command could not be started (for example, the program or the
 * working directory does not exist), when the request is invalid, or when
 * the request was aborted, or when `maxCaptureBytes` is exceeded. Executors
 * must honour capture limits for those limits to bound memory.
 *
 * Buffered node commands use an `Exec`, so a host process
 * can substitute its own (to add logging, run over SSH, or record calls in
 * tests).
 * @public
 */
export type Exec = (request: ExecRequest) => Promise<ExecResult>;

/** Invoke an executor with synchronous throws represented as promise rejections. */
export function invokeExec(exec: Exec, request: ExecRequest): Promise<ExecResult> {
  return Promise.resolve().then(() => exec(request));
}

/**
 * Executes a command while delivering original output bytes to an awaited sink.
 * Implementations must preserve order within each channel and bound buffering
 * while the sink is pending. Callbacks on different channels may overlap.
 * Successful completion waits for both output streams and all callbacks.
 * Cancellation rejects with the abort reason; sink rejection rejects with the
 * sink's error. Either stops observation and waits for pending callbacks to
 * settle before rejecting. Neither establishes that a remote command stopped.
 * @public
 */
export type StreamingExec = (
  request: ExecRequest,
  sink: (channel: 'stdout' | 'stderr', chunk: Uint8Array) => void | Promise<void>,
) => Promise<Pick<ExecResult, 'exitCode' | 'signal'>>;

/**
 * An {@link Exec} that runs commands as child processes of the current
 * process.
 *
 * Output is buffered in memory in full unless capture limits are supplied.
 * Overflow of `maxCaptureBytes` rejects; `maxStderrBytes` discards excess
 * stderr while continuing to drain it. The promise settles only once standard output and standard error
 * are closed by every process holding them. A child that leaves a
 * background process running with those streams open (for example
 * `sh -c 'daemon &'`) keeps the promise pending until that process exits
 * or closes them; redirect the background process's output, or use
 * `killProcessGroup` with an abort signal to end it.
 * @public
 */
export function createLocalExec(): Exec {
  return (request) =>
    new Promise<ExecResult>((resolve, reject) => {
      const { captureOutputBytes, signal } = request;
      if (
        request.maxStderrBytes !== undefined &&
        (!Number.isSafeInteger(request.maxStderrBytes) || request.maxStderrBytes < 0)
      ) {
        reject(new TypeError('Invalid stderr capture limit'));
        return;
      }
      if (
        request.maxCaptureBytes !== undefined &&
        (!Number.isSafeInteger(request.maxCaptureBytes) || request.maxCaptureBytes < 0)
      ) {
        reject(new TypeError('Invalid output capture limit'));
        return;
      }
      const killSignal = request.killSignal ?? 'SIGTERM';
      if (!Object.hasOwn(constants.signals, killSignal)) {
        reject(new TypeError(`Unknown killSignal: ${killSignal}`));
        return;
      }
      if (request.killProcessGroup === true && process.platform === 'win32') {
        reject(new TypeError('killProcessGroup is not supported on Windows'));
        return;
      }
      if (signal?.aborted) {
        // Rejecting with the signal's own reason is the AbortSignal
        // convention, whatever the caller chose as the reason.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(signal.reason);
        return;
      }

      const group = request.killProcessGroup === true;
      const child = spawn(request.command, request.args ?? [], {
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
        env: request.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        detached: group,
      });

      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let settled = false;
      let aborted = false;
      let exceeded = false;
      let captured = 0;
      let retainedStderr = 0;

      const onAbort = (): void => {
        aborted = true;
        const { pid } = child;
        if (pid === undefined) return;
        try {
          if (group) {
            process.kill(-pid, killSignal);
          } else {
            child.kill(killSignal);
          }
        } catch {
          // The process or group is already gone; 'close' settles the
          // promise either way.
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const settle = (finish: () => void): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        finish();
      };

      const collect = (chunks: Buffer[], chunk: Buffer): void => {
        if (exceeded || chunk.length === 0) return;
        captured += chunk.length;
        if (request.maxCaptureBytes !== undefined && captured > request.maxCaptureBytes) {
          exceeded = true;
          try {
            if (group && child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
            else child.kill('SIGKILL');
          } catch {
            // The child or its group has already exited.
          }
          child.stdout.destroy();
          child.stderr.destroy();
          return;
        }
        chunks.push(chunk);
      };
      child.stdout.on('data', (chunk: Buffer) => {
        collect(stdout, chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        const retained =
          request.maxStderrBytes === undefined
            ? chunk
            : chunk.subarray(0, Math.max(0, request.maxStderrBytes - retainedStderr));
        if (retained.length === 0) return;
        retainedStderr += retained.length;
        collect(stderr, retained.length === chunk.length ? retained : Buffer.from(retained));
      });

      // A child that exits without reading its input makes the write fail
      // with EPIPE. That is not an error of the command itself, and the
      // exit status still tells the caller what happened.
      child.stdin.on('error', () => undefined);
      if (request.stdin === undefined) {
        child.stdin.end();
      } else {
        child.stdin.end(request.stdin);
      }

      child.on('error', (error) => {
        // 'error' fires when the process could not be spawned, or when it
        // could not be killed. Only the first is fatal; after a failed kill
        // the child is still running and 'close' will follow.
        if (child.pid === undefined) {
          settle(() => {
            reject(error);
          });
        }
      });

      child.once('close', (exitCode, exitSignal) => {
        settle(() => {
          if (aborted && signal) {
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
            reject(signal.reason);
            return;
          }
          if (exceeded) {
            reject(new Error('Command output capture limit exceeded'));
            return;
          }
          const stdoutBytes = Buffer.concat(stdout);
          const stderrBytes = Buffer.concat(stderr);
          resolve({
            exitCode,
            signal: exitSignal,
            stdout: stdoutBytes.toString('utf8'),
            stderr: stderrBytes.toString('utf8'),
            ...(captureOutputBytes === true ? { stdoutBytes, stderrBytes } : {}),
          });
        });
      });
    });
}
