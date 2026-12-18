/** Admit guests under the pod lock and isolate their environment and streams. */
import type { Exec, ExecResult } from '../exec.js';
import type { GuestExecOptions } from '../pod-driver.js';
import { bareEnvironment, runBarePython } from './command.js';
import { BareSettingError } from './error.js';
import type { BareState } from './state.js';

/**
 * Apply settings in the process that will become the guest. The supervising
 * process holds the pod lock until the close-on-exec pipe confirms the exec
 * boundary or the child reports a refusal. Only the supervisor can put an
 * admission frame ahead of guest stdout. Guest stderr goes directly to Exec.
 */
const admission = String.raw`
import errno
import json
import os
import shutil
import signal

_, lock, holder, nice, mark, environment, *argv = sys.argv[1:]

def configure_nice():
    """Set and verify an absolute priority in the process that will exec."""
    target = int(nice)
    os.setpriority(os.PRIO_PROCESS, 0, target)
    return os.getpriority(os.PRIO_PROCESS, 0) == target

def configure_mark():
    """Use Darwin's process selector to set and read the internal mark."""
    import ctypes

    # Darwin sys/resource.h defines these selectors outside POSIX setpriority.
    prio_darwin_process = 4
    prio_darwin_bg = 0x1000
    libc = ctypes.CDLL(None, use_errno=True)
    libc.setpriority.argtypes = (ctypes.c_int, ctypes.c_uint, ctypes.c_int)
    libc.getpriority.argtypes = (ctypes.c_int, ctypes.c_uint)
    enabled = int(mark)
    if libc.setpriority(prio_darwin_process, 0, prio_darwin_bg if enabled else 0) != 0:
        return False
    return libc.getpriority(prio_darwin_process, 0) == enabled

def exec_guest():
    """Use the guest's search path and environment while handing off with execve."""
    env = json.loads(environment)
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

def run_guest(channel):
    """Apply settings before allowing guest code or its environment to take effect."""
    for setting, value, configure in [('nice', nice, configure_nice),
                                       ('darwinBackground', mark, configure_mark)]:
        if value:
            try:
                if not configure():
                    refuse(channel, setting)
            except (OSError, AttributeError, ImportError):
                refuse(channel, setting)
    try:
        signal.signal(signal.SIGPIPE, signal.SIG_DFL)
        os.write(channel, b'exec')
        exec_guest()
    except (OSError, ValueError):
        refuse(channel, ' failed')

with open(lock) as ownership:
    if ownership.read() != holder:
        raise RuntimeError('Bare admission lost its lock')

receipt, report = os.pipe()
output, guest_output = os.pipe()
pid = os.fork()
if pid == 0:
    os.close(receipt)
    os.close(output)
    os.dup2(guest_output, 1)
    os.close(guest_output)
    run_guest(report)

os.close(report)
os.close(guest_output)
# The report descriptor is non-inheritable. EOF confirms the attempted handoff
# has crossed exec or the child has exited, and no guest can extend the lock.
with os.fdopen(receipt) as channel:
    result = channel.read()
os.unlink(lock)

print(result or 'failed', flush=True)
with os.fdopen(output, 'rb') as guest_stdout:
    shutil.copyfileobj(guest_stdout, sys.stdout.buffer)
sys.stdout.buffer.flush()
_, status = os.waitpid(pid, 0)
if os.WIFSIGNALED(status):
    sig = os.WTERMSIG(status)
    if sig != signal.SIGKILL:
        signal.signal(sig, signal.SIG_DFL)
    os.kill(os.getpid(), sig)
sys.exit(os.WEXITSTATUS(status))
`;

/** Carry the lock through the guest exec and return its output and termination. */
export async function runPrioritized(
  exec: Exec,
  python: string,
  state: BareState,
  cwd: string,
  lock: string,
  holder: string,
  transfer: () => void,
  argv: readonly [string, ...string[]],
  settings?: GuestExecOptions,
): Promise<ExecResult> {
  const operands = [
    'admit',
    lock,
    holder,
    state.nice?.toString() ?? '',
    state.background === undefined ? '' : state.background ? '1' : '0',
    JSON.stringify(settings?.env ?? bareEnvironment),
    ...argv,
  ];
  const options = { cwd, stdin: settings?.stdin };
  transfer();
  const result = await runBarePython(exec, python, admission, operands, options);
  const end = result.stdout.indexOf('\n');
  const receipt = result.stdout.slice(0, end);
  if (receipt === 'nice' || receipt === 'darwinBackground') throw new BareSettingError(receipt);
  if (end < 0 || receipt !== 'exec') throw new Error('Could not start bare guest command');
  return { ...result, stdout: result.stdout.slice(end + 1) };
}
