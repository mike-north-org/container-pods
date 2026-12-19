/** Local streaming fixture: stop observation on cancellation or sink failure. */
import { spawn } from 'node:child_process';
import { addAbortListener, once } from 'node:events';
import type { StreamingExec } from '../src/exec.js';

export const stream: StreamingExec = async (request, sink) => {
  if (request.signal?.aborted) throw request.signal.reason;
  const child = spawn(request.command, request.args ?? [], { stdio: 'pipe' });
  child.stdin.on('error', () => undefined);
  child.stdin.end(request.stdin);
  let failed = false;
  let failure: unknown;
  const stop = (reason: unknown) => {
    if (failed) return;
    failed = true;
    failure = reason;
    child.kill('SIGKILL');
    child.stdout.destroy();
    child.stderr.destroy();
  };
  const abort = () => {
    stop(request.signal?.reason);
  };
  const hasFailed = () => failed;
  // A shared signal's other listeners must not suppress cancellation.
  const subscription = request.signal && addAbortListener(request.signal, abort);
  const relay = async (channel: 'stdout' | 'stderr', source: typeof child.stdout) => {
    try {
      for await (const chunk of source) {
        if (failed) break;
        await sink(channel, new Uint8Array(chunk as Buffer));
      }
    } catch (error) {
      stop(error);
    }
  };
  try {
    const closed = once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>;
    const [result] = await Promise.all([
      closed,
      relay('stdout', child.stdout),
      relay('stderr', child.stderr),
    ]);
    if (hasFailed()) throw failure;
    return { exitCode: result[0], signal: result[1] };
  } finally {
    subscription?.[Symbol.dispose]();
  }
};
