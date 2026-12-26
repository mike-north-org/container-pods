/** Fixed guest supervisor source. Plans and payloads enter exclusively through stdin. */

/** Python owns the lock descriptor, file publication and synchronous child lifetime. @internal */
export const guestUpdateSource = String.raw`
import base64
from contextlib import contextmanager, ExitStack
import fcntl
import json
import os
import resource
import select
import secrets
import selectors
import signal
import stat
import subprocess
import sys
import tempfile
import time

class StepExpired(Exception):
    # A deadline interrupts whichever guest operation currently owns the lock.
    pass

active_pid = None
active_gate = None
active_lock_fd = None
step_deadline = None
saved_alarm_handler = None
saved_signal_mask = None

def expire_step(signum, frame):
    remaining = step_deadline - time.monotonic()
    if remaining > 0:
        signal.setitimer(signal.ITIMER_REAL, min(remaining, 86400))
    else:
        try:
            if active_gate is not None:
                try:
                    os.close(active_gate)
                except OSError:
                    pass
            if active_pid is not None and not result_written:
                try:
                    os.kill(active_pid, signal.SIGKILL)
                except OSError:
                    pass
                try:
                    os.killpg(active_pid, signal.SIGKILL)
                except OSError:
                    pass
        finally:
            if active_lock_fd is not None:
                fcntl.flock(active_lock_fd, fcntl.LOCK_UN)
        raise StepExpired()

def spawn_step(step, env, input_file):
    # Publish the PID to the lock owner before credentials, chdir, or exec.
    stdout_read, stdout_write = os.pipe()
    stderr_read, stderr_write = os.pipe()
    error_read, error_write = os.pipe()
    gate_read, gate_write = os.pipe()
    global active_pid, active_gate
    active_gate = gate_write
    try:
        pid = os.fork()
    except OSError:
        active_gate = None
        for fd in (stdout_read, stdout_write, stderr_read, stderr_write, error_read, error_write, gate_read, gate_write):
            os.close(fd)
        raise
    if pid == 0:
        try:
            os.close(gate_write)
            if os.read(gate_read, 1) != b'1':
                os._exit(1)
            os.close(gate_read)
            os.setsid()
            signal.signal(signal.SIGALRM, saved_alarm_handler)
            signal.pthread_sigmask(signal.SIG_SETMASK, saved_signal_mask)
            # Match subprocess' default restoration of signals Python ignores.
            for name in ('SIGPIPE', 'SIGXFZ', 'SIGXFSZ'):
                if hasattr(signal, name):
                    signal.signal(getattr(signal, name), signal.SIG_DFL)
            os.dup2(input_file.fileno(), 0)
            os.dup2(stdout_write, 1)
            os.dup2(stderr_write, 2)
            # The error pipe closes on exec; no other descriptor, especially
            # the lock, may survive into the payload.
            os.set_inheritable(error_write, False)
            descriptor_dir = next((path for path in ('/proc/self/fd', '/dev/fd') if os.path.isdir(path)), None)
            if descriptor_dir is None:
                limit = resource.getrlimit(resource.RLIMIT_NOFILE)[0]
                if limit == resource.RLIM_INFINITY:
                    limit = 1048576
                os.closerange(3, error_write)
                os.closerange(error_write + 1, limit)
            else:
                for name in os.listdir(descriptor_dir):
                    if name.isdigit():
                        fd = int(name)
                        if fd > 2 and fd != error_write:
                            try:
                                os.close(fd)
                            except OSError:
                                pass
            identity = step['as']
            os.setgroups(identity['supplementaryGroups'])
            os.setgid(identity['gid'])
            os.setuid(identity['uid'])
            os.chdir(step['cwd'])
            os.execvpe(step['argv'][0], step['argv'], env)
        except BaseException:
            try:
                os.write(error_write, b'failed')
            except OSError:
                pass
            os._exit(127)
    active_pid = pid
    os.close(gate_read)
    os.write(gate_write, b'1')
    active_gate = None
    os.close(gate_write)
    os.close(stdout_write)
    os.close(stderr_write)
    os.close(error_write)
    return pid, os.fdopen(stdout_read, 'rb', buffering=0), os.fdopen(stderr_read, 'rb', buffering=0), os.fdopen(error_read, 'rb', buffering=0)

output_available = True
writing_record = False
result_written = False

def emit(*record):
    # The supervisor is the sole writer of the protocol. Both child channels
    # are data records, even when a child prints text that resembles control.
    global output_available, writing_record, result_written
    if not output_available:
        return False
    try:
        writing_record = True
        data = (json.dumps(record, separators=(',', ':')) + '\n').encode()
        if record[0] == 'result' and step_deadline is not None:
            # Fixed result variants fit the POSIX minimum atomic pipe write.
            if len(data) > 512:
                raise ValueError('oversized result record')
            # This supervisor is the sole writer. Once the pipe is writable,
            # an atomic small write cannot lose capacity to another writer.
            writing_record = False
            select.select([], [sys.stdout.fileno()], [])
            signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGALRM})
            try:
                if step_deadline is not None and time.monotonic() >= step_deadline:
                    expire_step(None, None)
                writing_record = True
                if os.write(sys.stdout.fileno(), data) != len(data):
                    output_available = False
                    return False
                result_written = True
                signal.setitimer(signal.ITIMER_REAL, 0)
                signal.signal(signal.SIGALRM, signal.SIG_IGN)
            finally:
                signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGALRM})
            writing_record = False
            return True
        while data:
            written = os.write(sys.stdout.fileno(), data)
            data = data[written:]
        writing_record = False
        return True
    except BrokenPipeError:
        output_available = False
        writing_record = False
        return False

@contextmanager
def parent(path):
    # Open each directory relative to the preceding inode. Trusted ownership
    # and mode exclude changes by unprivileged writers between dirfd operations.
    parts = path.split('/')[1:]
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open('/', flags)
    try:
        for part in [*parts[:-1], None]:
            info = os.fstat(fd)
            if info.st_uid != os.geteuid() or info.st_mode & 0o022:
                raise PermissionError('untrusted parent')
            if part is not None:
                next_fd = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = next_fd
        yield fd, parts[-1]
    finally:
        os.close(fd)

def regular_info(fd, name):
    # Test the inode type before opening so a special file cannot be used for I/O.
    try:
        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        raise OSError('not a regular file')
    return info

def matches(file, expected):
    # Keep the observation tied to the opened inode and the byte count exact.
    if os.fstat(file.fileno()).st_size != len(expected):
        return False
    for offset in range(0, len(expected), 65536):
        part = expected[offset:offset + 65536]
        if file.read(len(part)) != part:
            return False
    return not file.read(1)

@contextmanager
def staging(fd):
    # A private directory on the destination filesystem contains any unpublished inode.
    stage = '.container-pods-' + secrets.token_hex(12)
    os.mkdir(stage, 0o700, dir_fd=fd)
    try:
        private = os.open(stage, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        try:
            yield private
        finally:
            try:
                os.unlink('file', dir_fd=private)
            except FileNotFoundError:
                pass
            finally:
                os.close(private)
    finally:
        os.rmdir(stage, dir_fd=fd)

def publish(fd, name, contents, step):
    # Ownership precedes mode because chown may clear special bits. The rename
    # commits the change even if the private staging directory cannot be removed.
    published = False
    try:
        with staging(fd) as private:
            created = os.open('file', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=private)
            with os.fdopen(created, 'wb') as file:
                file.write(contents)
                file.flush()
                os.fchown(file.fileno(), step['uid'], step['gid'])
                os.fchmod(file.fileno(), step['mode'])
                info = os.fstat(file.fileno())
                if (stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid) != (
                    step['mode'], step['uid'], step['gid']
                ):
                    raise OSError('staged metadata differs')
            os.rename('file', name, src_dir_fd=private, dst_dir_fd=fd)
            published = True
    except OSError:
        if not published:
            raise
        return 'changed-with-cleanup-failure', 'Guest file was published but staging cleanup failed'
    return 'changed',

def install(step):
    contents = base64.b64decode(step['bytes'])
    expected = step.get('expected')
    with parent(step['path']) as (fd, name):
        info = regular_info(fd, name)
        if expected is not None and (info is None) != ('absent' in expected):
            return 'precondition-failed', 'Guest file presence differs'
        if info is not None:
            opened = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            with os.fdopen(opened, 'rb') as current:
                info = os.fstat(current.fileno())
                if not stat.S_ISREG(info.st_mode):
                    raise OSError('not a regular file')
                if expected is not None and not matches(current, base64.b64decode(expected['bytes'])):
                    return 'precondition-failed', 'Guest file contents differ'
                current.seek(0)
                if (stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid) == (
                    step['mode'], step['uid'], step['gid']
                ) and matches(current, contents):
                    return 'already-satisfied',
        return publish(fd, name, contents, step)

@contextmanager
def lock_file(step):
    # Keep the inode in place after release. O_EXCL distinguishes our creation
    # from an existing lock whose metadata must remain untouched.
    with parent(step['path']) as (fd, name):
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        if regular_info(fd, name) is None:
            try:
                opened = os.open(name, flags | os.O_CREAT | os.O_EXCL, step['createMode'], dir_fd=fd)
            except FileExistsError:
                opened = os.open(name, flags, dir_fd=fd)
            else:
                try:
                    os.fchmod(opened, step['createMode'])
                except OSError:
                    os.close(opened)
                    raise
        else:
            opened = os.open(name, flags, dir_fd=fd)
        try:
            info = os.fstat(opened)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or (
                info.st_uid != os.geteuid() or info.st_mode & 0o022
            ):
                raise PermissionError('untrusted lock')
            yield opened
        finally:
            os.close(opened)

def acquire(fd, wait):
    # A zero wait is one attempt. Only contention is eligible for waiting.
    deadline = time.monotonic() + wait
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            time.sleep(min(remaining, 0.05))
            if time.monotonic() >= deadline:
                return False

def run(index, step):
    # Template execution supplies a complete account environment. Numeric
    # execution inherits the supervisor's environment with explicit overrides.
    env = step.get('env', {})
    if not step.get('replaceEnv', False):
        env = {**os.environ, **env}
    # A private seekable input lets the supervisor drain both output pipes
    # concurrently without deadlocking on a child that writes before reading.
    with tempfile.TemporaryFile() as input_file:
        input_file.write(base64.b64decode(step.get('stdin', '')))
        input_file.seek(0)
        with ExitStack() as resources:
            if 'timeoutSeconds' in step:
                pid, stdout, stderr, launch_error = spawn_step(step, env, input_file)
                class Child:
                    def __init__(self):
                        self.pid = pid
                        self.stdout = stdout
                        self.stderr = stderr
                    def wait(self):
                        global active_pid
                        while True:
                            old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGALRM})
                            try:
                                waited, status = os.waitpid(pid, os.WNOHANG)
                                if waited:
                                    active_pid = None
                                    return os.waitstatus_to_exitcode(status)
                            finally:
                                signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)
                            time.sleep(0.01)
                child = Child()
                resources.enter_context(stdout)
                resources.enter_context(stderr)
                resources.enter_context(launch_error)
                if launch_error.read():
                    child.wait()
                    return 'failed', 'Guest could not perform the step'
            else:
                identity = step['as']
                def enter():
                    os.chdir(step['cwd'])
                child = resources.enter_context(subprocess.Popen(
                    step['argv'], preexec_fn=enter, env=env,
                    user=identity['uid'], group=identity['gid'], extra_groups=identity['supplementaryGroups'],
                    stdin=input_file, stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=True,
                ))
            pipes = resources.enter_context(selectors.DefaultSelector())
            # Only the output pipes survive into the executed payload; the
            # lock remains under the supervisor's control.
            pipes.register(child.stdout, selectors.EVENT_READ, 'stdout')
            pipes.register(child.stderr, selectors.EVENT_READ, 'stderr')
            connected = True
            remaining_output = step.get('maxOutputBytes')
            truncated = False
            while pipes.get_map():
                for key, _ in pipes.select():
                    chunk = os.read(key.fd, 16384)
                    if chunk:
                        if remaining_output is not None:
                            truncated = truncated or len(chunk) > remaining_output
                            chunk = chunk[:remaining_output]
                            remaining_output -= len(chunk)
                        # Keep draining even after disconnect so the foreground
                        # payload can finish under the supervisor's lock.
                        if connected and chunk:
                            connected = emit(key.data, index, base64.b64encode(chunk).decode('ascii'))
                    else:
                        pipes.unregister(key.fileobj)
            code = child.wait()
    if code >= 0:
        result = (('completed' if code == 0 else 'failed'), code, None)
        return (*result, True) if truncated else result
    try:
        name = signal.Signals(-code).name
    except ValueError:
        name = None
    result = ('failed', None, name)
    return (*result, True) if truncated else result

def systemctl(*args):
    # Use the guest system manager and machine-readable properties. Keep
    # diagnostics out of the protocol and never allow interactive prompts.
    return subprocess.run(
        ['systemctl', '--system', '--no-ask-password', '--no-pager', *args],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env={**os.environ, 'LC_ALL': 'C'},
    )

def enablement(unit):
    # is-enabled uses a nonzero status for a valid disabled observation.
    result = systemctl('is-enabled', '--', unit)
    state = result.stdout.strip()
    if result.returncode == 0 and state == b'enabled':
        return 'enabled'
    if result.returncode > 0 and state == b'disabled':
        return 'disabled'
    return None

def systemd(step):
    action = step['action']
    if action == 'daemon-reload':
        if systemctl(action).returncode:
            return 'failed', 'Guest systemd reload failed'
        return 'completed',
    unit = step['unit']
    if action in ('enable', 'disable'):
        desired = 'enabled' if action == 'enable' else 'disabled'
        if enablement(unit) == desired:
            return 'already-satisfied',
        # Keep enablement, manager reload and activation independently ordered.
        if systemctl('--no-reload', action, '--', unit).returncode:
            return 'failed', 'Guest systemd enablement action failed'
        return ('changed' if enablement(unit) == desired else 'completed'),
    if action in ('start', 'stop'):
        observed = systemctl('show', '--property=ActiveState', '--property=LoadState', '--', unit)
        if observed.returncode or b'LoadState=not-found' in observed.stdout.splitlines():
            return 'failed', 'Guest systemd could not observe the unit'
        desired = b'ActiveState=active' if action == 'start' else b'ActiveState=inactive'
        if desired in observed.stdout.splitlines():
            return 'already-satisfied',
    if systemctl(action, '--', unit).returncode:
        return 'failed', 'Guest systemd job failed'
    # A job can complete without leaving a unit active (for example a oneshot).
    return 'completed',

def execute(steps, lock_fd=None):
    # A failed acknowledgement terminates this phase before the next step.
    global output_available, result_written
    for index, step in enumerate(steps):
        global active_pid, active_gate, active_lock_fd, step_deadline, saved_alarm_handler, saved_signal_mask
        active_pid = None
        active_gate = None
        active_lock_fd = lock_fd
        step_deadline = None
        result_written = False
        timed = step['kind'] == 'run' and 'timeoutSeconds' in step
        if timed:
            saved_signal_mask = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGALRM})
            saved_alarm_handler = signal.getsignal(signal.SIGALRM)
        try:
            if timed:
                signal.signal(signal.SIGALRM, expire_step)
                step_deadline = time.monotonic() + step['timeoutSeconds']
                signal.setitimer(signal.ITIMER_REAL, min(step['timeoutSeconds'], 86400))
                signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGALRM})
            try:
                if step['kind'] == 'install-file':
                    result = install(step)
                elif step['kind'] == 'systemd':
                    result = systemd(step)
                else:
                    result = run(index, step)
            except (OSError, ValueError, OverflowError, subprocess.SubprocessError):
                result = ('failed', 'Guest could not perform the step')
            delivered = emit('result', index, *result)
            if timed:
                signal.setitimer(signal.ITIMER_REAL, 0)
                signal.signal(signal.SIGALRM, signal.SIG_IGN)
        except StepExpired:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, signal.SIG_IGN)
            step_deadline = None
            if result_written:
                break
            if writing_record:
                output_available = False
            else:
                emit('result', index, 'indeterminate', 'Guest step time limit expired')
            break
        finally:
            if timed:
                signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGALRM})
                signal.setitimer(signal.ITIMER_REAL, 0)
                signal.signal(signal.SIGALRM, saved_alarm_handler)
                signal.pthread_sigmask(signal.SIG_SETMASK, saved_signal_mask)
        if not delivered or result[0] in (
            'failed', 'indeterminate', 'precondition-failed', 'changed-with-cleanup-failure'
        ):
            break

def execute_locked(plan):
    # A lock refusal proves that no protected step started. A done record
    # follows closure of the descriptor, including after a failing child.
    acquired = False
    try:
        with lock_file(plan['lock']) as fd:
            acquired = acquire(fd, plan['lock']['waitSeconds'])
            if acquired:
                execute(plan['steps'], fd)
    except OSError:
        if acquired:
            raise
        emit('lock', 'failed')
    else:
        if not acquired:
            emit('lock', 'lock-busy')
    emit('done')

def relay_locked(plan):
    # LXD can kill the attached PID on disconnect. A separate session owns
    # the lock and waits for its foreground payloads. Only the relay inherits
    # the attachment streams; the supervisor reports through a private pipe.
    reader, writer = os.pipe()
    pid = os.fork()
    if pid == 0:
        try:
            os.close(reader)
            os.setsid()
            with open(os.devnull, 'r+b', buffering=0) as null:
                os.dup2(null.fileno(), 0)
                os.dup2(null.fileno(), 2)
            os.dup2(writer, 1)
            os.close(writer)
            execute_locked(plan)
            os._exit(0)
        finally:
            os._exit(1)
    os.close(writer)
    try:
        with os.fdopen(reader, 'rb', buffering=0) as records:
            while chunk := records.read(32768):
                sys.stdout.buffer.write(chunk)
                sys.stdout.buffer.flush()
    except BrokenPipeError:
        # Closing the read end lets the supervisor detect loss of the relay.
        pass
    _, status = os.waitpid(pid, 0)
    if status:
        sys.exit(1)

def main(plan):
    if sys.version_info < (3, 9) or os.geteuid() != 0 or not (
        hasattr(fcntl, 'flock') and hasattr(os, 'O_NOFOLLOW') and
        {os.open, os.mkdir, os.rename, os.rmdir, os.stat, os.unlink} <= os.supports_dir_fd
    ):
        sys.exit(1)
    if plan.get('probe'):
        if plan.get('systemd') and systemctl('show', '--property=Version').returncode:
            sys.exit(1)
        print('container-pods-guest-update/1', flush=True)
        return
    if 'lock' in plan:
        relay_locked(plan)
    else:
        execute(plan['steps'])
        emit('done')

main(json.load(sys.stdin))
`;
