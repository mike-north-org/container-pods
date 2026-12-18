import { spawn } from 'node:child_process';

/**
 * One command to run on a node.
 *
 * The command runs directly, never through a shell, so arguments are passed
 * through as given.
 */
export interface ExecRequest {
  /** Program to run. Resolved against `PATH` when it has no slash. */
  readonly command: string;
  /** Arguments, passed as given. */
  readonly args?: readonly string[];
  /**
   * The child's whole environment. When given, it replaces the host
   * process's environment rather than adding to it. When left out, the
   * child inherits the host process's environment.
   */
  readonly env?: Readonly<Record<string, string>>;
  /** Working directory. When left out, the host process's working directory. */
  readonly cwd?: string;
  /**
   * Bytes for the child's standard input, which is closed after they are
   * written. When left out, standard input is closed at once.
   */
  readonly stdin?: string | Uint8Array;
  /**
   * Aborting sends `killSignal` to the child. The returned promise then
   * rejects with the signal's reason once the child has exited.
   */
  readonly signal?: AbortSignal;
  /**
   * Signal sent to the child when `signal` aborts. Defaults to `SIGTERM`,
   * matching Node's own default. A child that ignores it keeps running and
   * the promise stays pending; pass `SIGKILL` if that is not acceptable.
   */
  readonly killSignal?: NodeJS.Signals;
}

/** What happened when a command ran to completion. */
export interface ExecResult {
  /** Exit code, or `null` when the child was ended by a signal. */
  readonly exitCode: number | null;
  /** The signal that ended the child, or `null` when it exited on its own. */
  readonly signal: NodeJS.Signals | null;
  /** Everything the child wrote to standard output, decoded as UTF-8. */
  readonly stdout: string;
  /** Everything the child wrote to standard error, decoded as UTF-8. */
  readonly stderr: string;
}

/**
 * Runs a command and reports how it ended.
 *
 * A non-zero exit status is a result, not an error: the promise resolves
 * and the caller decides what the status means. The promise rejects only
 * when the command could not be started (for example, the program does not
 * exist) or when the request was aborted.
 *
 * The library reaches the node only through an `Exec`, so a host process
 * can substitute its own (to add logging, run over SSH, or record calls in
 * tests).
 */
export type Exec = (request: ExecRequest) => Promise<ExecResult>;

/**
 * An {@link Exec} that runs commands as child processes of the current
 * process. Output is buffered in memory in full, so it suits commands with
 * modest output.
 */
export function createLocalExec(): Exec {
  return (request) =>
    new Promise<ExecResult>((resolve, reject) => {
      const { signal } = request;
      if (signal?.aborted) {
        // Rejecting with the signal's own reason is the AbortSignal
        // convention, whatever the caller chose as the reason.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(signal.reason);
        return;
      }

      const child = spawn(request.command, request.args ?? [], {
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
        env: request.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });

      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let settled = false;
      let aborted = false;

      const onAbort = (): void => {
        aborted = true;
        child.kill(request.killSignal ?? 'SIGTERM');
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const settle = (finish: () => void): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        finish();
      };

      child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));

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
          resolve({
            exitCode,
            signal: exitSignal,
            stdout: Buffer.concat(stdout).toString('utf8'),
            stderr: Buffer.concat(stderr).toString('utf8'),
          });
        });
      });
    });
}
