/** Admit guests under the pod lock and isolate their environment and streams. */
import type { Exec, ExecRequest, ExecResult } from '../exec.js';
import type { GuestExecOptions } from '../pod-driver.js';
import { bareEnvironment } from './command.js';
import { BareSettingError } from './error.js';
import type { BareState } from './state.js';

/**
 * Apply settings in the process that will become the guest. The supervising
 * process holds the pod lock until the close-on-exec pipe confirms the exec
 * boundary or the child reports a refusal. Only the supervisor can put an
 * admission frame ahead of guest stdout. Guest stderr goes directly to Exec.
 */
const admission = String.raw`
import json
import os
import shutil
import signal
import subprocess
import sys

lock, holder, platform, nice, mark, environment, *argv = sys.argv[1:]

def configure_nice():
    # BSD renice uses absolute positional priority. util-linux uses absolute
    # -n when POSIXLY_CORRECT is absent from the management environment.
    pid = str(os.getpid())
    value = [nice] if platform == 'macos' else ['-n', nice]
    subprocess.run(['/usr/bin/renice', *value, '-p', pid], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return subprocess.check_output(['/bin/ps', '-o', 'ni=', '-p', pid]).strip() == nice.encode()

def configure_mark():
    # Darwin sys/resource.h defines PRIO_DARWIN_PROCESS and PRIO_DARWIN_BG.
    # Targeting self sets the internal mark, including when clearing it.
    os.setpriority(4, 0, 0x1000 if mark == '1' else 0)
    return os.getpriority(4, 0) == int(mark)

def refuse(channel, status):
    os.write(channel, status.encode())
    os._exit(1)

def run_guest(channel):
    for setting, value, configure in [('nice', nice, configure_nice),
                                       ('darwinBackground', mark, configure_mark)]:
        if value:
            try:
                if not configure():
                    refuse(channel, setting)
            except (OSError, subprocess.SubprocessError):
                refuse(channel, setting)
    try:
        signal.signal(signal.SIGPIPE, signal.SIG_DFL)
        os.write(channel, b'exec')
        os.execvpe(argv[0], argv, json.loads(environment))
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
  platform: 'macos' | 'linux',
  state: BareState,
  cwd: string,
  lock: string,
  holder: string,
  transfer: () => void,
  argv: readonly [string, ...string[]],
  settings?: GuestExecOptions,
): Promise<ExecResult> {
  const request: ExecRequest = {
    command: '/usr/bin/python3',
    args: [
      '-ISB',
      '-c',
      admission,
      lock,
      holder,
      platform,
      state.nice?.toString() ?? '',
      state.background === undefined ? '' : state.background ? '1' : '0',
      JSON.stringify(settings?.env ?? bareEnvironment),
      ...argv,
    ],
    cwd,
    env: bareEnvironment,
    stdin: settings?.stdin,
  };
  transfer();
  const result = await exec(request);
  const end = result.stdout.indexOf('\n');
  const receipt = result.stdout.slice(0, end);
  if (receipt === 'nice' || receipt === 'darwinBackground') throw new BareSettingError(receipt);
  if (end < 0 || receipt !== 'exec') throw new Error('Could not start bare guest command');
  return { ...result, stdout: result.stdout.slice(end + 1) };
}
