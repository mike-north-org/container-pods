/** Admit guests under the pod lock and attribute termination without relaying guest output. */
import { randomUUID } from 'node:crypto';
import type { ExecResult } from '../exec.js';
import type { GuestExecOptions } from '../pod-driver.js';
import { classifyInvocation, structuredRefusal } from '../invocation-boundary.js';
import { markLibraryError } from '../error-ownership.js';
import { bareEnvironment } from './command.js';
import { BareAdmissionError, BareExecutorError, BareLockError, BareSettingError } from './error.js';
import { podControl } from './filesystem-source.js';
import { bareControlError, type bareNode } from './filesystem.js';

/** The leading newline belongs to the trailer, even when the guest left a partial line. */
const trailerPrefix = '\ncontainer-pods-admission:';

/**
 * Apply settings in the process that will become the guest. The supervising
 * process holds the pod lock until the close-on-exec pipe closes at exec or
 * child death. Both guest output descriptors go directly to Exec. Only the
 * supervisor writes the nonce-tagged trailer after observing the child exit.
 */
const admission =
  podControl +
  String.raw`
import errno
import signal

argv = operands

def control_frame():
    """Read the control frame from fd 0 without buffering any guest input."""
    def exact(size):
        chunks = []
        while size:
            chunk = os.read(0, min(size, 65536))
            if not chunk:
                raise ValueError('Truncated bare guest control frame')
            chunks.append(chunk)
            size -= len(chunk)
        return b''.join(chunks)

    return json.loads(exact(int.from_bytes(exact(4), 'big')))

def emit_trailer(nonce, receipt, termination=''):
    """Write a single bounded control record alongside the guest's stderr."""
    # The whole line fits within POSIX's minimum PIPE_BUF, so a descendant's
    # writes to the same pipe can precede or follow it without splitting it.
    line = (${JSON.stringify(trailerPrefix)} + nonce + ' ' + receipt + '\t' + termination + '\n')
    os.write(2, line.encode('ascii'))

def configure_nice(target):
    """Set and verify an absolute priority in the process that will exec."""
    os.setpriority(os.PRIO_PROCESS, 0, int(target))
    return os.getpriority(os.PRIO_PROCESS, 0) == target

def configure_mark(enabled):
    """Use Darwin's process selector to set and read the internal mark."""
    import ctypes

    # Darwin sys/resource.h defines these selectors outside POSIX setpriority.
    prio_darwin_process = 4
    prio_darwin_bg = 0x1000
    libc = ctypes.CDLL(None, use_errno=True)
    libc.setpriority.argtypes = (ctypes.c_int, ctypes.c_uint, ctypes.c_int)
    libc.getpriority.argtypes = (ctypes.c_int, ctypes.c_uint)
    if libc.setpriority(prio_darwin_process, 0, prio_darwin_bg if enabled else 0) != 0:
        return False
    return libc.getpriority(prio_darwin_process, 0) == enabled

def exec_guest(env):
    """Use the guest's search path and environment while handing off with execve."""
    if '/' in argv[0]:
        os.execve(argv[0], argv, env)
    else:
        failure = None
        for directory in os.get_exec_path(env):
            try:
                os.execve(os.path.join(directory, argv[0]), argv, env)
            except OSError as error:
                if failure is None and error.errno not in (errno.ENOENT, errno.ENOTDIR):
                    failure = error
        raise failure or FileNotFoundError(argv[0])

def refuse(channel, status):
    """Report a pre-exec failure on the private receipt pipe."""
    os.write(channel, status.encode())
    os._exit(1)

def run_guest(channel, state, env):
    """Apply settings without writing guest stdout or stderr before execve."""
    for setting, key, configure in [('nice', 'nice', configure_nice),
                                    ('darwinBackground', 'background', configure_mark)]:
        if key in state:
            try:
                if not configure(state[key]):
                    refuse(channel, setting)
            except (OSError, AttributeError, ImportError):
                refuse(channel, setting)
    try:
        signal.signal(signal.SIGPIPE, signal.SIG_DFL)
        os.write(channel, b'exec')
        exec_guest(env)
    except BaseException:
        refuse(channel, ' failed')

def admit(env):
    """Hold the pod lock until a refusal or the child's exec boundary."""
    acquire_lock()
    pid = None
    can_release = True
    try:
        clean_stage()
        try:
            state = read_state(pod, admission=True)
        except MissingSlot:
            return 'missing', None
        except MissingState:
            return 'invalid-state', None
        if state['status'] != 'running':
            return 'stopped', None
        os.chdir(os.path.join(pod, 'workspace'))
        # Python's pipe descriptors are non-inheritable across exec. The
        # standard output and error descriptors are inherited as supplied.
        receipt, report = os.pipe()
        gate_read, gate_write = os.pipe()
        pid = os.fork()
        if pid == 0:
            # The child must never unwind the parent's lock cleanup, even if
            # descriptor setup or a priority probe fails unexpectedly.
            try:
                os.close(receipt)
                os.close(gate_write)
                if os.read(gate_read, 1) != b'1':
                    os._exit(1)
                os.close(gate_read)
                run_guest(report, state, env)
            finally:
                os._exit(1)

        can_release = False
        try:
            os.close(gate_read)
            admitted = False
            try:
                identity = {'pid': pid, 'pgid': os.getpgid(pid), 'start': process_start(pid)}
                state.setdefault('processes', []).append(identity)
                write_state(pod, state)
                os.write(gate_write, b'1')
                admitted = True
            except BaseException:
                os.close(gate_write)
                gate_write = None
                os.close(report)
                os.close(receipt)
                if not admitted:
                    os.waitpid(pid, 0)
                    pid = None
                    can_release = True
                raise
            finally:
                if gate_write is not None:
                    os.close(gate_write)
            os.close(report)
            # EOF means the child crossed exec or died. In either case it can
            # make no further admission decision using the old state.
            with os.fdopen(receipt) as channel:
                result = channel.read()
            can_release = True
        except OSError:
            result = 'lock-error'
    finally:
        if can_release:
            try:
                release_lock()
            except LockError:
                if pid is None:
                    raise
                result = 'lock-error'
    return result or 'indeterminate', pid

frame = control_frame()
nonce = frame['nonce']
try:
    receipt, pid = admit(frame['env'])
except (JournalError, LockError) as error:
    emit_trailer(nonce, 'journal-error' if isinstance(error, JournalError) else 'lock-error')
    sys.exit(1)

if pid is None:
    emit_trailer(nonce, receipt)
    sys.exit(1)
_, status = os.waitpid(pid, 0)
if os.WIFSIGNALED(status):
    termination = signal.Signals(os.WTERMSIG(status)).name
elif os.WIFEXITED(status):
    termination = str(os.WEXITSTATUS(status))
else:
    termination = ''
emit_trailer(nonce, receipt, termination)
`;

/**
 * Return the observed guest termination with its original output. An exec
 * attempt followed by a signal and no output leaves the handoff ambiguous.
 */
export async function runPrioritized(
  node: ReturnType<typeof bareNode>,
  root: string,
  name: string,
  argv: readonly [string, ...string[]],
  settings?: GuestExecOptions,
): Promise<ExecResult> {
  const nonce = randomUUID();
  const frame = Buffer.from(
    JSON.stringify({ env: { ...bareEnvironment, ...settings?.env }, nonce }),
  );
  const length = Buffer.alloc(4);
  length.writeUInt32BE(frame.length);
  const input = Buffer.concat([length, frame, Buffer.from(settings?.stdin ?? '')]);
  const result = await classifyInvocation(
    'bare.exec.refusal',
    async (boundary) => {
      const observation = await boundary.dispatch(() =>
        node(admission, 'admit', name, argv, input).then(
          (result) => ({ kind: 'result' as const, result }),
          (cause: unknown) => ({ kind: 'rejection' as const, cause }),
        ),
      );
      if (observation.kind === 'rejection') return observation;
      const result = observation.result;
      if (!result.stdoutBytes || !result.stderrBytes) return observation;
      if (readTrailer(result, result.stderrBytes, nonce)?.receipt === 'invalid-state')
        throw structuredRefusal(markLibraryError(new TypeError('Invalid bare state')));
      return observation;
    },
    (error): error is Error => error instanceof TypeError,
  );
  if (result.kind === 'rejection') {
    if (result.cause instanceof BareLockError)
      throw new BareAdmissionError(name, { cause: result.cause });
    throw result.cause;
  }
  const execution = result.result;
  if (!execution.stdoutBytes || !execution.stderrBytes) throw new BareExecutorError(execution);
  const trailer = readTrailer(execution, execution.stderrBytes, nonce);
  if (!trailer) throw new BareAdmissionError(name, execution);
  const { receipt, termination, output } = trailer;
  const controlError = bareControlError(root, name, receipt);
  if (controlError) {
    if (termination !== '') throw new BareAdmissionError(name, { ...output, cause: controlError });
    throw controlError;
  }
  if (receipt === 'nice' || receipt === 'darwinBackground') throw new BareSettingError(receipt);
  if (receipt === 'stopped') throw new Error(`Bare pod is not running: ${name}`);
  if (receipt === 'missing') throw new Error(`Bare pod does not exist: ${name}`);
  if (receipt === 'exec failed') throw new Error(`Could not start bare guest command: ${name}`);
  if (receipt === 'exec' && termination !== '') {
    const exitCode = Number(termination);
    if (exitCode >= 0 && exitCode <= 255) return { ...output, exitCode, signal: null };
    if (
      termination.startsWith('SIG') &&
      (execution.stdoutBytes.length > 0 || output.stderrBytes.length > 0)
    ) {
      return { ...output, exitCode: null, signal: termination as NodeJS.Signals };
    }
  }
  throw new BareAdmissionError(name, output);
}

/** Excise only the complete nonce-tagged line before decoding stderr. */
function readTrailer(result: ExecResult, bytes: Uint8Array, nonce: string) {
  const stderr = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const prefix = trailerPrefix + nonce + ' ';
  const records: { start: number; end: number; match: RegExpExecArray }[] = [];
  let position = 0;
  for (;;) {
    const start = stderr.indexOf(prefix, position);
    if (start < 0) break;
    const body = start + prefix.length;
    const end = stderr.indexOf('\n', body);
    if (end < 0) break;
    const match = /^([a-zA-Z -]+)\t(\d{1,3}|SIG[A-Z0-9]+)?$/.exec(
      stderr.subarray(body, end).toString(),
    );
    if (match) records.push({ start, end, match });
    position = end + 1;
  }
  const selected =
    records.find(
      (record) =>
        record.match[2] !== undefined ||
        ['exec', 'exec failed', 'indeterminate'].includes(record.match[1] ?? ''),
    ) ?? (records.length === 1 ? records[0] : undefined);
  if (!selected) return;
  const { start, end, match } = selected;
  const receipt = match[1];
  if (!receipt) return;
  const termination = match[2] ?? '';
  const stderrBytes = Buffer.concat([stderr.subarray(0, start), stderr.subarray(end + 1)]);
  return {
    receipt,
    termination,
    output: { ...result, stderr: stderrBytes.toString('utf8'), stderrBytes },
  };
}
