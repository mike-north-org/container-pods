/** Admit guests under the pod lock and isolate their environment and streams. */
import type { ExecResult } from '../exec.js';
import type { GuestExecOptions } from '../pod-driver.js';
import { bareEnvironment } from './command.js';
import { BareAdmissionError, BareSettingError } from './error.js';
import { podControl } from './filesystem-source.js';
import type { bareNode } from './filesystem.js';

/**
 * Apply settings in the process that will become the guest. The supervising
 * process holds the pod lock until the close-on-exec pipe closes at exec or
 * child death. Only the supervisor can frame guest stdout. Guest stderr goes
 * directly to Exec.
 */
const admission =
  podControl +
  String.raw`
import errno
import io
import signal

argv = operands

def guest_environment():
    """Read the control frame from fd 0 without buffering any guest input."""
    def exact(size):
        chunks = []
        while size:
            chunk = os.read(0, min(size, 65536))
            if not chunk:
                raise ValueError('Truncated bare guest environment')
            chunks.append(chunk)
            size -= len(chunk)
        return b''.join(chunks)

    return json.loads(exact(int.from_bytes(exact(4), 'big')))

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

def admit():
    """Acquire only after the supervisor starts and finish admission before releasing."""
    env = guest_environment()
    acquire_lock()
    can_release = True
    try:
        clean_stage()
        state = read_state(pod)
        if state['status'] != 'running':
            print('stopped', flush=True)
            sys.exit(1)
        os.chdir(os.path.join(pod, 'workspace'))
        receipt, report = os.pipe()
        output, guest_output = os.pipe()
        pid = os.fork()
        if pid == 0:
            # The child must never unwind the parent's lock cleanup, even if
            # descriptor setup or a priority probe fails unexpectedly.
            try:
                os.close(receipt)
                os.close(output)
                os.dup2(guest_output, 1)
                os.close(guest_output)
                run_guest(report, state, env)
            finally:
                os._exit(1)

        can_release = False
        try:
            os.close(report)
            os.close(guest_output)
            # EOF means the child crossed exec or died. In either case it can
            # make no further admission decision using the old state.
            with os.fdopen(receipt) as channel:
                result = channel.read()
            can_release = True
        except OSError as error:
            raise LockError() from error
    finally:
        if can_release:
            release_lock()
    return result, output, pid

try:
    result, output, pid = admit()
except (JournalError, LockError) as error:
    report_control_error(error)

print(result or 'indeterminate', flush=True)
captured = io.BytesIO()
with os.fdopen(output, 'rb') as guest_stdout:
    shutil.copyfileobj(guest_stdout, captured)
_, status = os.waitpid(pid, 0)
if os.WIFSIGNALED(status):
    termination = {'signal': signal.Signals(os.WTERMSIG(status)).name, 'exitCode': None}
else:
    termination = {'signal': None, 'exitCode': os.WEXITSTATUS(status)}
print(json.dumps(termination), flush=True)
sys.stdout.buffer.write(captured.getvalue())
sys.stdout.buffer.flush()
`;

/** Carry the lock through the guest exec and return its output and termination. */
export async function runPrioritized(
  node: ReturnType<typeof bareNode>,
  name: string,
  argv: readonly [string, ...string[]],
  settings?: GuestExecOptions,
): Promise<ExecResult> {
  const env = Buffer.from(JSON.stringify(settings?.env ?? bareEnvironment));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(env.length);
  const input = Buffer.concat([length, env, Buffer.from(settings?.stdin ?? '')]);
  const result = await node(admission, 'admit', name, argv, input);
  const end = result.stdout.indexOf('\n');
  const receipt = result.stdout.slice(0, end);
  if (receipt === 'nice' || receipt === 'darwinBackground') throw new BareSettingError(receipt);
  if (receipt === 'stopped') throw new Error(`Bare pod is not running: ${name}`);
  const statusEnd = result.stdout.indexOf('\n', end + 1);
  if (end < 0 || receipt === 'indeterminate' || statusEnd < 0) {
    throw new BareAdmissionError(name);
  }
  if (receipt !== 'exec') throw new Error(`Could not start bare guest command: ${name}`);
  let status: { exitCode: number | null; signal: NodeJS.Signals | null };
  try {
    const parsed: unknown = JSON.parse(result.stdout.slice(end + 1, statusEnd));
    if (typeof parsed !== 'object' || parsed === null) throw new Error();
    status = parsed as typeof status;
    if (!(
      (Number.isInteger(status.exitCode) && status.signal === null) ||
      (status.exitCode === null && typeof status.signal === 'string')
    ))
      throw new Error();
  } catch {
    throw new BareAdmissionError(name);
  }
  return { ...result, ...status, stdout: result.stdout.slice(statusEnd + 1) };
}
