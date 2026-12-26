/** Inline Python source for node-local management. It runs without writing helper files. */

/** Shared control paths, validation and lock ownership for management and admission. */
export const podControl = String.raw`
import json
import os
import shutil
import stat
import time
from uuid import UUID, uuid4

operation, root, name, holder, platform, *operands = sys.argv[1:]
pod = os.path.join(root, name)
prefix = '.container-pods-' + name + '.'
lock = os.path.join(root, prefix + 'lock')
journal = os.path.join(root, prefix + 'stage')

class LockError(Exception):
    """The caller may need to account for a holder before operating again."""

class LockRefused(LockError):
    """A pre-existing lock prevented this invocation from claiming ownership."""

class JournalError(Exception):
    """Recovery could not establish authority over the recorded stage."""

def entry(path):
    """Distinguish an absent entry from an unreadable entry, without following links."""
    try:
        return os.lstat(path)
    except FileNotFoundError:
        return None

def directory(path):
    """Require a real directory at a managed path."""
    current = entry(path)
    if current is None or not stat.S_ISDIR(current.st_mode):
        raise ValueError('Expected a real directory: ' + path)

def absent(path):
    """Refuse occupied names, including dangling links."""
    if entry(path) is not None:
        raise FileExistsError('Destination already exists: ' + path)

def read_private(path, dir_fd=None):
    """Read library-owned data without opening foreign links, pipes or devices."""
    def regular(current):
        return stat.S_ISREG(current.st_mode) and current.st_nlink == 1

    if not regular(os.stat(path, dir_fd=dir_fd, follow_symlinks=False)):
        raise ValueError('Invalid bare control file: ' + path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    with os.fdopen(fd, encoding='utf-8') as stream:
        if not regular(os.fstat(stream.fileno())):
            raise ValueError('Invalid bare control file: ' + path)
        return stream.read()

def write_exclusive(path, data):
    """Create a private control or staging file without replacing an existing entry."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
    except BaseException:
        os.unlink(path)
        raise

class MissingSlot(FileNotFoundError):
    """The exact slot name was absent from the root."""

class MissingState(FileNotFoundError):
    """The observed slot directory has no state file."""

def read_state(place, workspace=None, admission=False):
    """Validate the whole saved state before it can authorize a mutation or guest."""
    if place == pod and name not in os.listdir(root):
        raise MissingSlot('Bare pod does not exist: ' + name)
    if not admission:
        directory(place)
        directory(os.path.join(place, 'workspace') if workspace is None else workspace)
        state_text = read_private(os.path.join(place, 'state.json'))
        data = json.loads(state_text)
        return validate_state(data)
    fd = os.open(place, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        observed = os.fstat(fd)
        try:
            data = json.loads(read_private('state.json', dir_fd=fd))
        except FileNotFoundError as error:
            if name not in os.listdir(root):
                raise ValueError('Bare pod changed during observation') from error
            current = os.lstat(place)
            if (current.st_dev, current.st_ino) != (observed.st_dev, observed.st_ino):
                raise ValueError('Bare pod changed during observation') from error
            raise MissingState('Invalid bare state') from error
    finally:
        os.close(fd)
    directory(os.path.join(place, 'workspace') if workspace is None else workspace)
    return validate_state(data)

def validate_state(data):
    """Require the complete saved state contract before returning it."""
    if (not isinstance(data, dict)
        or set(data) - {'status', 'metadata', 'nice', 'background', 'instanceId', 'creationInstanceId', 'processes'}
        or ('processes' in data and (not isinstance(data['processes'], list) or any(
            not isinstance(item, dict) or set(item) != {'pid', 'pgid', 'start'}
            or type(item['pid']) is not int or item['pid'] <= 0 or item['pid'] > 9007199254740991
            or type(item['pgid']) is not int or item['pgid'] <= 0 or item['pgid'] > 9007199254740991
            or not isinstance(item['start'], str) or not item['start']
            for item in data['processes'])))
        or ('creationInstanceId' in data and (not isinstance(data['creationInstanceId'], str) or not data['creationInstanceId']))
        or ('instanceId' in data and (not isinstance(data['instanceId'], str) or not data['instanceId']))
        or data.get('status') not in ('stopped', 'running')
        or not isinstance(data.get('metadata'), dict)
        or any(not isinstance(value, str) for value in data['metadata'].values())
        or ('nice' in data and (type(data['nice']) not in (int, float)
                               or not -20 <= data['nice'] <= 19 or int(data['nice']) != data['nice']))
        or ('background' in data and (platform != 'macos' or type(data['background']) is not bool))):
        raise ValueError('Invalid bare state')
    return data

def write_state(place, state):
    """Replace a complete state record while the pod lock excludes other writers."""
    directory(place)
    temp = os.path.join(place, '.state-' + str(uuid4()))
    try:
        write_exclusive(temp, json.dumps(state).encode('ascii'))
        os.replace(temp, os.path.join(place, 'state.json'))
    finally:
        if entry(temp) is not None:
            os.unlink(temp)

def process_start(pid):
    """Identify a process incarnation without trusting a PID alone."""
    if platform == 'linux':
        with open('/proc/' + str(pid) + '/stat', 'rb') as stream:
            value = stream.read()
        end = value.rfind(b')')
        if end < 0 or value[end + 1:end + 2] != b' ':
            raise ValueError('Invalid process stat')
        tail = value[end + 2:].split()
        if len(tail) < 20 or not tail[19].isdigit():
            raise ValueError('Invalid process stat')
        return tail[19].decode('ascii')
    import subprocess
    # lstart is wall-clock text. Pin the zone so that a later change of the
    # host's time zone cannot make a live process look like a reused PID.
    result = subprocess.run(['/bin/ps', '-o', 'lstart=', '-p', str(pid)],
                            capture_output=True, text=True,
                            env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC'})
    if result.returncode != 0 or result.stderr:
        raise ValueError('Process start time unavailable')
    value = result.stdout.strip()
    if not value:
        raise ValueError('Missing process start time')
    return value

def recorded_processes(state):
    """Find live recorded incarnations, refusing to guess on inspection errors."""
    live = set()
    for item in state.get('processes', []):
        pid = item['pid']
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            continue
        except PermissionError as error:
            # Another user's process can hold a reused PID; a guest can also change credentials.
            try:
                reused = process_start(pid) != item['start']
            except (OSError, ValueError):
                reused = False
            if reused:
                continue
            raise ValueError('Cannot inspect pid ' + str(pid) + ' with kill: errno ' + str(error.errno)) from error
        try:
            if platform == 'linux' and linux_process_status(pid)[1] == 'Z':
                tasks = os.listdir('/proc/' + str(pid) + '/task')
                if not any(linux_process_status(pid, int(task))[1] != 'Z' for task in tasks if task.isdigit()):
                    continue
            if process_start(pid) == item['start']:
                live.add(pid)
        except (OSError, ValueError) as error:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                continue
            except PermissionError as permission:
                raise ValueError('Cannot inspect pid ' + str(pid) + ' with kill: errno ' + str(permission.errno)) from permission
            raise ValueError('Cannot inspect pid ' + str(pid) + ' start or task state: errno ' + str(getattr(error, 'errno', 'invalid'))) from error
    return live

def linux_process_status(pid, task=None):
    """Read real credentials and process state from the kernel status record."""
    path = '/proc/' + str(pid) + ('' if task is None else '/task/' + str(task))
    with open(path + '/status', 'rb') as stream:
        lines = stream.read().splitlines()
    uids = [line.split()[1:] for line in lines if line.startswith(b'Uid:')]
    states = [line.split()[1:] for line in lines if line.startswith(b'State:')]
    if len(uids) != 1 or len(uids[0]) != 4 or not uids[0][0].isdigit() or len(states) != 1 or not states[0]:
        raise ValueError('Invalid process status')
    return int(uids[0][0]), states[0][0].decode('ascii')

def linux_workspace_processes(workspace):
    """Observe workspace working directories visible in the process filesystem."""
    import errno
    live = set()
    uninspectable = 0
    base = os.path.realpath(workspace)
    try:
        processes = os.listdir('/proc')
    except OSError as error:
        raise ValueError('Cannot inspect /proc: errno ' + str(error.errno)) from error
    for name in processes:
        if not name.isdigit():
            continue
        try:
            tasks = os.listdir('/proc/' + name + '/task')
        except FileNotFoundError:
            continue
        except (OSError, ValueError, UnicodeError) as error:
            if isinstance(error, OSError) and error.errno in (errno.ENOENT, errno.ESRCH):
                continue
            raise ValueError('Cannot inspect /proc/' + name + '/task: errno ' + str(getattr(error, 'errno', 'invalid'))) from error
        for task in tasks:
            if not task.isdigit():
                continue
            path = '/proc/' + name + '/task/' + task + '/status'
            try:
                uid, state = linux_process_status(int(name), int(task))
                if uid != os.geteuid() or state == 'Z':
                    continue
                path = '/proc/' + name + '/task/' + task + '/cwd'
                target = os.readlink(path)
            except (FileNotFoundError, ProcessLookupError):
                continue
            except (OSError, ValueError, UnicodeError) as error:
                if isinstance(error, OSError) and error.errno in (errno.ENOENT, errno.ESRCH):
                    continue
                if isinstance(error, OSError) and path.endswith('/cwd') and error.errno in (errno.EACCES, errno.EPERM):
                    uninspectable += 1
                    continue
                raise ValueError('Cannot inspect ' + path + ': errno ' + str(getattr(error, 'errno', 'invalid'))) from error
            if target == base or target.startswith(base + '/'):
                live.add(int(name))
    return live, uninspectable

def macos_workspace_processes(workspace):
    """Read lsof's process fields for working directories under the workspace."""
    import subprocess
    try:
        result = subprocess.run(['/usr/sbin/lsof', '+w', '-a', '-u', str(os.geteuid()), '-d', 'cwd', '-Fpn', '+D', workspace],
                                capture_output=True, text=True)
    except OSError as error:
        raise ValueError('Cannot run /usr/sbin/lsof: errno ' + str(error.errno)) from error
    if result.returncode not in (0, 1) or result.stderr:
        raise ValueError('Cannot complete /usr/sbin/lsof scan: exit ' + str(result.returncode))
    live = set()
    pid = None
    field = None
    for line in result.stdout.splitlines():
        if line.startswith('p'):
            if not line[1:].isdigit() or int(line[1:]) <= 0 or (pid is not None and field != 'name'):
                return None
            pid = int(line[1:])
            field = 'pid'
        elif line == 'fcwd' and field == 'pid':
            field = 'cwd'
        elif line.startswith('n') and len(line) > 1 and field == 'cwd':
            live.add(pid)
            field = 'name'
        else:
            return None
    if pid is not None and field != 'name':
        return None
    return live

def observe_drain(state, workspace=None):
    """Combine recorded incarnations and visible workspace working directories."""
    try:
        recorded = recorded_processes(state)
        if workspace is None:
            workspace = os.path.join(pod, 'workspace')
        try:
            if platform == 'linux':
                scan = linux_workspace_processes(workspace)
                if scan is None:
                    return {'status': 'undetermined', 'reason': 'Linux workspace scan unavailable'}
                observed, uninspectable = scan
            else:
                observed, uninspectable = macos_workspace_processes(workspace), 0
        except (OSError, ValueError) as error:
            return {'status': 'undetermined', 'reason': str(error)}
        if recorded is None or observed is None:
            return {'status': 'undetermined', 'reason': 'Process inspection unavailable or incomplete'}
        pids = sorted(recorded | observed)
        return {'status': 'not-drained', 'pids': pids, 'uninspectable': uninspectable} if pids else {'status': 'drained', 'uninspectable': uninspectable}
    except OSError as error:
        return {'status': 'undetermined', 'reason': 'Process inspection failed: errno ' + str(error.errno)}
    except ValueError as error:
        return {'status': 'undetermined', 'reason': str(error)}

def acquire_lock():
    """Claim the pod on the node, even when the caller loses its connection."""
    if not os.path.isdir(root):
        raise ValueError('Invalid bare root')
    deadline = time.monotonic() + 3
    while True:
        try:
            write_exclusive(lock, holder.encode('ascii'))
            return
        except FileExistsError:
            if time.monotonic() >= deadline:
                raise LockRefused()
            time.sleep(.025)
        except OSError as error:
            raise LockError() from error

def require_holder():
    """Only an invocation with the recorded ownership token may continue a transaction."""
    try:
        if read_private(lock) == holder:
            return
    except (OSError, ValueError) as error:
        raise LockError() from error
    raise LockError()

def release_lock():
    """Give up ownership only after the node has stopped changing pod state."""
    require_holder()
    try:
        os.unlink(lock)
    except OSError as error:
        raise LockError() from error

def contains(ancestor, descendant):
    """Compare directory identities so aliases and case folding respect the same boundary."""
    target = os.stat(ancestor)
    current = os.path.realpath(descendant, strict=True)
    while True:
        if os.path.samestat(target, os.stat(current)):
            return True
        parent = os.path.dirname(current)
        if parent == current:
            return False
        current = parent

def erase(path):
    """Delete directory entries themselves and restore access only on doomed directories."""
    pending = [(path, False)]
    while pending:
        current, visited = pending.pop()
        if visited:
            os.rmdir(current)
            continue
        info = entry(current)
        if info is None:
            continue
        if not stat.S_ISDIR(info.st_mode):
            os.unlink(current)
            continue
        if info.st_mode & 0o700 != 0o700:
            os.chmod(current, info.st_mode | 0o700)
        pending.append((current, True))
        pending.extend((os.path.join(current, child), False) for child in os.listdir(current))

def archive_parent(path):
    """Keep archives out of managed slots, including when their parent is an alias."""
    parent = os.path.dirname(path)
    if contains(root, parent) and not contains(parent, root):
        raise ValueError('Archive destination is beneath a managed root entry')
    if os.path.basename(path).lower().startswith('.container-pods-'):
        raise ValueError('Archive destination uses a reserved name')
    return os.path.realpath(parent, strict=True)

def stage_location(record):
    """Derive the only stage path a record can authorize for this pod and operation."""
    if (not isinstance(record, dict) or set(record) != {'pod', 'operation', 'target', 'token'}
        or record['pod'] != name):
        raise ValueError('Invalid stage record')
    kind, target, token = record['operation'], record['target'], record['token']
    if not isinstance(token, str) or str(UUID(token, version=4)) != token:
        raise ValueError('Invalid stage token')
    if kind in ('create', 'import') and target is None:
        parent, payload = root, 'pod'
    elif kind == 'export' and isinstance(target, str) and os.path.isabs(target):
        parent, payload = archive_parent(target), 'archive'
        if target != os.path.join(parent, os.path.basename(target)) or not os.path.basename(target):
            raise ValueError('Invalid stage destination')
    else:
        raise ValueError('Invalid stage operation')
    stage = os.path.join(parent, prefix + kind + '-' + token)
    return stage, os.path.join(stage, payload)

def create_stage(kind, target=None):
    """Record a private payload's identity outside the payload that will be renamed."""
    record = {'pod': name, 'operation': kind, 'target': target, 'token': str(uuid4())}
    stage, payload = stage_location(record)
    absent(stage)
    os.mkdir(stage, 0o700)
    stage_identity = os.lstat(stage)
    try:
        if kind == 'export':
            write_exclusive(payload, b'')
        else:
            os.mkdir(payload, 0o700)
        saved = os.lstat(payload)
        identity = [record['token'], saved.st_dev, saved.st_ino]
        write_exclusive(os.path.join(stage, 'owner'), json.dumps(identity).encode('ascii'))
        # Recovery may observe a journal only after its ownership proof exists,
        # and only whole: an interrupted write must not look like a foreign journal.
        temporary = journal + '-tmp'
        if entry(temporary) is not None:
            os.unlink(temporary)
        write_exclusive(temporary, json.dumps(record).encode('ascii'))
        os.rename(temporary, journal)
    except BaseException:
        current = entry(stage)
        if current is not None and (current.st_dev, current.st_ino) == (stage_identity.st_dev, stage_identity.st_ino):
            erase(stage)
        raise
    return payload

def owned_stage(expected=None):
    """Validate the journal, namespace, owner and entry types before touching a stage."""
    try:
        record = json.loads(read_private(journal))
        stage, payload = stage_location(record)
        kind = record['operation']
        current = entry(stage)
        if expected is not None and kind != expected:
            raise ValueError('Missing transaction stage')
        if current is None and expected is None:
            return stage, payload, kind, None
        directory(stage)
        if expected is None and not os.listdir(stage):
            # Cleanup removes the owner last, so only the empty directory remains.
            return stage, payload, kind, ''
        proof = read_private(os.path.join(stage, 'owner'))
        identity = json.loads(proof)
        if (not isinstance(identity, list) or len(identity) != 3
            or identity[0] != record['token'] or any(type(value) is not int for value in identity[1:])
            or set(os.listdir(stage)) - {'owner', os.path.basename(payload)}):
            raise ValueError('Invalid stage owner or layout')
        saved = entry(payload)
        if saved is None:
            if expected is not None:
                raise ValueError('Missing transaction payload')
        elif (
            identity[1:] != [saved.st_dev, saved.st_ino]
            or kind == 'export' and (not stat.S_ISREG(saved.st_mode) or saved.st_nlink != 1)
            or kind != 'export' and not stat.S_ISDIR(saved.st_mode)
        ):
            raise ValueError('Invalid stage payload')
        return stage, payload, kind, proof
    except (OSError, ValueError, TypeError) as error:
        raise JournalError() from error

def clean_stage(force=False, expected=None):
    """Recover only the verified payload and its reserved control entries."""
    completed = recover_retired(force, expected)
    completed = recover_quarantine(force, expected) or completed
    if entry(journal) is None:
        return completed
    stage, payload, kind, proof = owned_stage()
    if proof == '':
        os.rmdir(stage)
    elif proof is not None:
        if kind != 'export':
            erase(payload)
        elif entry(payload) is not None:
            os.unlink(payload)
        marker = os.path.join(stage, 'owner')
        os.unlink(marker)
        try:
            os.rmdir(stage)
        except OSError:
            write_exclusive(marker, proof.encode('ascii'))
            raise
    os.unlink(journal)
    return completed

def recover_retired(force=False, expected=None):
    """Finish deletion of retired slots in this pod's reserved namespace."""
    reserved = prefix + 'retired-'
    completed = False
    for candidate in os.listdir(root):
        if not candidate.startswith(reserved) or not candidate.endswith('.receipt'):
            continue
        token = candidate[len(reserved):-len('.receipt')]
        try:
            if str(UUID(token, version=4)) != token:
                raise ValueError('Invalid retired token')
            receipt = os.path.join(root, candidate)
            retired = os.path.join(root, reserved + token)
            identity = json.loads(read_private(receipt))
            if (not isinstance(identity, list) or len(identity) not in (2, 3)
                or any(type(value) is not int for value in identity[:2])
                or (len(identity) == 3 and identity[2] is not None and not isinstance(identity[2], str))):
                raise ValueError('Invalid retired receipt')
            incarnation = identity[2] if len(identity) == 3 else None
            identity = identity[:2]
            # Deletion may already have consumed the saved state, so prefer the recorded incarnation.
            verified = force and expected is not None and incarnation is not None
            if verified and incarnation != expected:
                print('replaced:' + json.dumps([expected, incarnation]), flush=True)
                sys.exit(2)
            saved = entry(retired)
            if saved is not None:
                if identity != [saved.st_dev, saved.st_ino] or not stat.S_ISDIR(saved.st_mode):
                    raise ValueError('Invalid retired identity')
                if verified:
                    pass
                elif force:
                    check_recovery_identity(retired, token, expected)
                else:
                    recheck_retired(retired, token)
                erase(os.path.join(retired, '.quarantine-' + token))
                erase(retired)
            elif entry(pod) is not None:
                if name not in os.listdir(root):
                    raise ValueError('Invalid pending retirement name')
                directory(pod)
                current = os.lstat(pod)
                if identity != [current.st_dev, current.st_ino]:
                    raise ValueError('Invalid pending retirement identity')
                if verified:
                    pass
                elif force:
                    check_recovery_identity(pod, token, expected)
                else:
                    recheck_retired(pod, token)
                os.rename(pod, retired)
                erase(os.path.join(retired, '.quarantine-' + token))
                erase(retired)
            elif force and expected is not None and not verified:
                raise ValueError('Cannot verify retired incarnation')
            os.unlink(receipt)
            completed = True
        except (OSError, ValueError, TypeError, RecursionError) as error:
            raise JournalError() from error
    return completed

def check_recovery_identity(place, token, expected):
    """Fence explicit recovery against a different or unverifiable incarnation."""
    if place == pod and name not in os.listdir(root):
        raise ValueError('Invalid recovery name')
    directory(place)
    if expected is None:
        return
    workspace = os.path.join(place, '.quarantine-' + token)
    if entry(workspace) is None:
        # Forced removal retires the slot without quarantining its workspace.
        workspace = os.path.join(place, 'workspace')
    actual = read_state(place, workspace).get('instanceId')
    if actual != expected:
        print('replaced:' + json.dumps([expected, actual]), flush=True)
        sys.exit(2)

def recheck_retired(place, token):
    """Require a fresh drain observation before deleting surviving workspace data."""
    workspace = os.path.join(place, '.quarantine-' + token)
    if entry(workspace) is None:
        return
    state = read_state(place, workspace)
    if observe_drain(state, workspace)['status'] != 'drained':
        raise JournalError()

def recover_quarantine(force=False, expected=None):
    """Restore an interrupted removal only when the recorded workspace identity matches."""
    marker = os.path.join(pod, '.remove-journal')
    if entry(marker) is None:
        return
    try:
        record = json.loads(read_private(marker))
        if (not isinstance(record, dict)
            or set(record) not in ({'token', 'identity'}, {'token', 'identity', 'deleting'})
            or ('deleting' in record and record['deleting'] is not True)
            or not isinstance(record['identity'], list) or len(record['identity']) != 2
            or any(type(value) is not int for value in record['identity'])):
            raise ValueError('Invalid quarantine record')
        token = record['token']
        if str(UUID(token, version=4)) != token:
            raise ValueError('Invalid quarantine token')
        quarantine = os.path.join(pod, '.quarantine-' + token)
        workspace = os.path.join(pod, 'workspace')
        saved = entry(quarantine)
        if record.get('deleting') is True:
            if entry(workspace) is not None:
                raise ValueError('Unexpected workspace during deletion')
            if saved is not None and [saved.st_dev, saved.st_ino] != record['identity']:
                raise ValueError('Invalid quarantine identity')
            if force:
                check_recovery_identity(pod, token, expected)
            else:
                recheck_retired(pod, token)
            retire_pod(token)
            return True
        if saved is not None:
            if entry(workspace) is not None or [saved.st_dev, saved.st_ino] != record['identity']:
                raise ValueError('Invalid quarantine identity')
            os.rename(quarantine, workspace)
        else:
            current = entry(workspace)
            if current is None or [current.st_dev, current.st_ino] != record['identity']:
                raise ValueError('Missing or replaced quarantine workspace')
        os.unlink(marker)
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise JournalError() from error

def retire_pod(token):
    """Publish slot identity before its atomic retirement and recursive cleanup."""
    retired = os.path.join(root, prefix + 'retired-' + token)
    receipt = retired + '.receipt'
    temporary = retired + '.receipt-tmp'
    if entry(temporary) is not None:
        os.unlink(temporary)
    current = os.lstat(pod)
    quarantine = os.path.join(pod, '.quarantine-' + token)
    try:
        state = read_state(pod, None if entry(quarantine) is None else quarantine)
        incarnation = state.get('instanceId')
    except (OSError, ValueError, TypeError, RecursionError):
        # Damaged state must not block a removal that has already been authorized.
        incarnation = None
    write_exclusive(temporary, json.dumps([current.st_dev, current.st_ino, incarnation]).encode('ascii'))
    os.rename(temporary, receipt)
    os.rename(pod, retired)
    erase(os.path.join(retired, '.quarantine-' + token))
    erase(retired)
    os.unlink(receipt)

def report_control_error(error):
    """Use a dedicated receipt for failures the caller needs to handle by type."""
    print('journal-error' if isinstance(error, JournalError) else 'lock-error', flush=True)
    sys.exit(1)
`;

/** Perform management transactions and publish complete pod or archive payloads by rename. */
export const filesystem =
  podControl +
  String.raw`
from contextlib import contextmanager

def copy_image(image, workspace):
    """Copy image data, modes, mtimes and links without importing host protection metadata."""
    current = os.lstat(image)
    mode = current.st_mode
    if stat.S_ISLNK(mode):
        os.symlink(os.readlink(image), workspace)
    elif stat.S_ISREG(mode):
        shutil.copyfile(image, workspace)
    elif stat.S_ISDIR(mode):
        os.mkdir(workspace, 0o700)
        for child in os.listdir(image):
            copy_image(os.path.join(image, child), os.path.join(workspace, child))
    else:
        raise ValueError('Unsupported image entry: ' + image)
    if not stat.S_ISLNK(mode):
        os.chmod(workspace, stat.S_IMODE(mode))
    elif os.chmod in os.supports_follow_symlinks:
        os.chmod(workspace, stat.S_IMODE(mode), follow_symlinks=False)
    os.utime(workspace, ns=(current.st_mtime_ns, current.st_mtime_ns), follow_symlinks=False)

def sample_workspace(path):
    """Count allocated 512-byte blocks once per inode on the workspace filesystem."""
    try:
        device = os.lstat(path).st_dev
        pending = [path]
        counted = set()
        blocks = 0
        while pending:
            current = pending.pop()
            info = os.lstat(current)
            if info.st_dev != device:
                continue
            if stat.S_ISDIR(info.st_mode):
                pending.extend(os.path.join(current, child) for child in os.listdir(current))
            elif info.st_nlink > 1:
                if info.st_ino in counted:
                    continue
                counted.add(info.st_ino)
            blocks += info.st_blocks
    except OSError:
        # An incomplete traversal cannot support a resource sample.
        return
    print(blocks * 512)

def verify_archive_entries(path):
    """Refuse special entries even when the tar writer would silently omit them."""
    pending = [path]
    while pending:
        current = pending.pop()
        mode = os.lstat(current).st_mode
        if stat.S_ISREG(mode) or stat.S_ISLNK(mode):
            continue
        if not stat.S_ISDIR(mode):
            raise ValueError('Unsupported archive entry: ' + current)
        pending.extend(os.path.join(current, child) for child in os.listdir(current))

def validate_archive_names(member):
    """Member names and link payloads must be representable as portable UTF-8."""
    for name in (member.name, member.linkname):
        try:
            name.encode('utf-8', errors='strict')
        except UnicodeError as error:
            raise ValueError('Invalid bare archive name or link name: expected UTF-8') from error
        if '\0' in name:
            raise ValueError('Invalid bare archive name or link name: embedded NUL')

def create_archive(stage):
    """Write a plain PAX tar with file metadata and symbolic link payloads."""
    import tarfile

    workspace = os.path.join(pod, 'workspace')
    verify_archive_entries(workspace)
    def metadata(info):
        """Limit PAX metadata to the portable archive contract and exact mtimes."""
        validate_archive_names(info)
        ns = os.lstat(os.path.join(pod, info.name)).st_mtime_ns
        sign = '-' if ns < 0 else ''
        seconds, fraction = divmod(abs(ns), 1000000000)
        info.pax_headers = {'mtime': f'{sign}{seconds}.{fraction:09d}'}
        info.mtime = 0
        info.uid = info.gid = 0
        info.uname = info.gname = ''
        return info
    with tarfile.open(stage, 'w', format=tarfile.PAX_FORMAT, dereference=False) as archive:
        archive.add(workspace, arcname='workspace', filter=metadata)
        archive.add(os.path.join(pod, 'state.json'), arcname='state.json', filter=metadata)

def member_path(name):
    """Only the saved state and paths within the workspace belong in an archive."""
    parts = name.split('/')
    if name != 'state.json' and (
        parts[0] != 'workspace' or any(part in ('', '.', '..') for part in parts)
    ):
        raise ValueError('Invalid bare archive path: ' + name)
    return parts

def pax_fields(data):
    """Check every PAX record, including records older tar readers silently ignore."""
    import re
    from math import isfinite

    fields = {}
    offset = 0
    while offset < len(data):
        match = re.match(rb'([1-9][0-9]*) ', data[offset:offset + 24])
        if match is None:
            raise ValueError('Invalid bare archive PAX length')
        end = offset + int(match[1])
        record = data[offset + match.end():end]
        key, separator, value = record[:-1].partition(b'=')
        if (end > len(data) or not record.endswith(b'\n') or not separator
            or re.fullmatch(rb'[A-Za-z0-9_.-]+', key) is None or b'\0' in value):
            raise ValueError('Invalid bare archive PAX record')
        if key not in (b'path', b'linkpath', b'size', b'mtime'):
            raise ValueError('Unsupported bare archive PAX key')
        if key in (b'path', b'linkpath'):
            value.decode('utf-8', errors='strict')
        if key == b'size' and re.fullmatch(rb'[0-9]+', value) is None:
            raise ValueError('Invalid bare archive PAX integer')
        if key == b'mtime' and (re.fullmatch(rb'-?[0-9]+(\.[0-9]+)?', value) is None or not isfinite(float(value))):
            raise ValueError('Invalid bare archive PAX time')
        fields[key] = value
        offset = end
    return fields

def validate_tar(stream):
    """Walk physical headers so a corrupt member cannot masquerade as end of archive."""
    import tarfile

    block = tarfile.BLOCKSIZE
    zero = bytes(block)
    pending_pax = None
    while True:
        header = stream.read(block)
        if header == zero:
            if pending_pax is not None or stream.read(block) != zero:
                raise ValueError('Invalid bare archive terminator')
            # Writers may add zero padding to a complete record.
            while tail := stream.read(64 * block):
                if len(tail) % block or any(tail):
                    raise ValueError('Invalid data after bare archive terminator')
            stream.seek(0)
            return
        try:
            member = tarfile.TarInfo.frombuf(header, 'utf-8', 'surrogateescape')
        except tarfile.HeaderError as error:
            raise ValueError('Invalid bare archive header') from error
        # PAX overrides must not hide invalid bytes in the physical ustar fields.
        try:
            for field in (header[0:100], header[157:257], header[345:500]):
                field.split(b'\0', 1)[0].decode('utf-8', errors='strict')
        except UnicodeError as error:
            raise ValueError('Invalid bare archive header: expected UTF-8') from error
        size = member.size
        if size < 0:
            raise ValueError('Invalid bare archive size')
        if member.type == tarfile.XHDTYPE:
            if pending_pax is not None or size == 0:
                raise ValueError('Invalid bare archive PAX member')
            data = stream.read(size)
            if len(data) != size:
                raise ValueError('Truncated bare archive PAX member')
            pending_pax = pax_fields(data)
            stream.seek(-size, os.SEEK_CUR)
        else:
            if member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE,
                                    tarfile.SYMTYPE, tarfile.LNKTYPE):
                raise ValueError('Unsupported archive entry: ' + member.name)
            if pending_pax is not None and b'size' in pending_pax:
                size = int(pending_pax[b'size'])
            if not member.isfile() and size != 0:
                raise ValueError('Invalid bare archive member size')
            pending_pax = None
        stream.seek((size + block - 1) // block * block, os.SEEK_CUR)

@contextmanager
def open_verified_tar(source):
    """Validate and extract from the same open archive file."""
    import tarfile

    with open(source, 'rb') as stream:
        validate_tar(stream)
        with tarfile.open(fileobj=stream, mode='r:', encoding='utf-8', errorlevel=2) as archive:
            yield archive

def extract_archive(source, stage):
    """Extract data into an empty stage before making any symlink observable."""
    members = {}
    metadata = []
    links = []
    with open_verified_tar(source) as archive:
        for member in archive:
            validate_archive_names(member)
            parts = member_path(member.name)
            if member.name in members:
                raise ValueError('Duplicate bare archive entry: ' + member.name)
            if not (member.isfile() or member.isdir() or member.issym() or member.islnk()):
                raise ValueError('Unsupported archive entry: ' + member.name)
            if ((parts[0] == 'state.json' and not member.isfile()) or
                (member.name == 'workspace' and not member.isdir())):
                raise ValueError('Invalid bare archive layout')

            destination = os.path.join(stage, member.name)
            if member.issym():
                # Keep even outward-pointing links as inert payloads. Create all
                # parents first so a link cannot become an extraction ancestor.
                os.makedirs(os.path.dirname(destination), exist_ok=True)
                links.append((destination, member))
            else:
                if not member.isdir():
                    absent(destination)
                if member.islnk():
                    member_path(member.linkname)
                    target = members.get(member.linkname)
                    if member.linkname == 'state.json' or target is None or not target.isfile():
                        raise ValueError('Invalid bare archive hard link: ' + member.name)
                archive.extract(member, stage, set_attrs=False, filter='data')
                metadata.append((destination, member))
            members[member.name] = member

    if 'workspace' not in members or 'state.json' not in members:
        raise ValueError('Invalid bare archive layout')
    for destination, member in links:
        absent(destination)
        os.symlink(member.linkname, destination)
        os.utime(destination, (member.mtime, member.mtime), follow_symlinks=False)

    # Directory times must follow creation of all children. Restore ordinary
    # permission bits without restoring ownership or privileged mode bits.
    for destination, member in reversed(sorted(metadata, key=lambda pair: pair[0].count('/'))):
        os.utime(destination, (member.mtime, member.mtime), follow_symlinks=False)
        os.chmod(destination, member.mode & 0o777)

def publish_pod(stage):
    """Use the kernel's no-replace rename; a missing primitive is a refusal."""
    import ctypes

    libc = ctypes.CDLL(None, use_errno=True)
    source, target = os.fsencode(stage), os.fsencode(pod)
    if sys.platform == 'darwin':
        rename = libc.renamex_np
        rename.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint)
        result = rename(source, target, 4)  # RENAME_EXCL
    else:
        rename = libc.renameat2
        rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
        result = rename(-100, source, -100, target, 1)  # AT_FDCWD, RENAME_NOREPLACE
    if result != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), pod)

def change_admission(status):
    """Transition admission under the lock, preserving metadata and settings."""
    state = read_state(pod)
    if state['status'] == status:
        if status == 'running':
            raise ValueError('Bare pod is already running: ' + name)
        return
    state['status'] = status
    write_state(pod, state)

def staged_operation():
    """Keep recovery under the lock and acknowledge a commit before attempting cleanup."""
    if operation == 'finish-import':
        _, payload, _, _ = owned_stage('import')
    retained = False
    published = False
    try:
        if operation == 'create':
            image, status, instance_id = operands
            absent(pod)
            directory(image)
            if contains(image, root):
                raise ValueError('Image contains the bare root')
            payload = create_stage('create')
            copy_image(image, os.path.join(payload, 'workspace'))
            write_state(payload, {'status': status, 'metadata': json.load(sys.stdin), 'instanceId': instance_id, 'creationInstanceId': instance_id})
            publish_pod(payload)
        elif operation == 'export':
            read_state(pod)
            requested, = operands
            target = os.path.join(archive_parent(requested), os.path.basename(requested))
            payload = create_stage('export', target)
            create_archive(payload)
            os.replace(payload, target)
        elif operation == 'prepare-import':
            source, instance_id = operands
            absent(pod)
            payload = create_stage('import')
            extract_archive(source, payload)
            state = read_state(payload)
            state['instanceId'] = instance_id
            state.pop('processes', None)
            write_state(payload, state)
            print(state['status'], flush=True)
            print(json.dumps(state.get('instanceId')), flush=True)
            retained = True
            return True
        else:
            if operands == ['refuse']:
                return False
            publish_pod(payload)
        published = True
        print('published', flush=True)
        return False
    finally:
        if not retained:
            try:
                clean_stage()
            except (OSError, JournalError):
                if not published:
                    raise

def require_pod_slot():
    """Accept a readable pod, or a damaged one holding only entries this library creates."""
    if name not in os.listdir(root):
        raise FileNotFoundError('Bare pod does not exist: ' + name)
    directory(pod)
    try:
        read_state(pod)
    except (OSError, ValueError, RecursionError) as error:
        import re
        token = '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}'
        owned = re.compile('state[.]json|workspace|[.]remove-journal|[.](state|quarantine|remove-journal|remove-initial)-' + token)
        # An interrupted deletion can leave the directory empty.
        if any(owned.fullmatch(child) is None for child in os.listdir(pod)):
            raise ValueError('Not a bare pod: ' + name) from error

def manage():
    """Run one management operation, returning whether its continuation needs the lock."""
    if operation in ('start', 'stop', 'prepare-restart', 'remove', 'identity-check') and operands and operands[0].startswith('expected:'):
        expected = operands.pop(0)[len('expected:'):]
        actual = read_state(pod).get('instanceId')
        if actual != expected:
            print('replaced:' + json.dumps([expected, actual]), flush=True)
            sys.exit(2)
    if operation == 'identity-check':
        return False
    if operation in ('create', 'export', 'prepare-import', 'finish-import'):
        return staged_operation()
    if operation in ('start', 'stop', 'prepare-restart', 'finish-restart'):
        if operation == 'start' or (operation == 'finish-restart' and operands == ['allow']):
            change_admission('running')
        elif operation != 'finish-restart':
            change_admission('stopped')
        if operation == 'prepare-restart':
            print(json.dumps(read_state(pod).get('instanceId')), flush=True)
        return operation == 'prepare-restart'
    if operation in ('read', 'inventory-read'):
        # Case-insensitive lookup must still use the name actually in inventory.
        if entry(pod) is not None and name in os.listdir(root):
            state = read_state(pod)
            print(json.dumps({'state': state, 'drain': observe_drain(state)} if operation == 'inventory-read' else state))
    elif operation == 'metadata':
        state = read_state(pod)
        state['metadata'].update(json.load(sys.stdin))
        write_state(pod, state)
    elif operation == 'setting':
        state = read_state(pod)
        key, = operands
        value = json.load(sys.stdin)
        if value is None:
            state.pop(key, None)
        else:
            state[key] = value
        write_state(pod, state)
    elif operation == 'sample':
        read_state(pod)
        sample_workspace(os.path.join(pod, 'workspace'))
    elif operation == 'drain':
        print(json.dumps(observe_drain(read_state(pod))))
    elif operation == 'remove' and operands == ['force']:
        # An expected identity was already verified. Without one, damaged state must not block removal.
        require_pod_slot()
        # Leave the pod's name before deleting, so no partial pod remains visible.
        retire_pod(str(uuid4()))
    elif operation == 'remove':
        state = read_state(pod)
        if operands == ['ordinary'] and state['status'] == 'running':
            raise ValueError('Cannot remove running bare pod: ' + name)
        if operands == ['ordinary']:
            workspace = os.path.join(pod, 'workspace')
            identity = os.lstat(workspace)
            token = str(uuid4())
            quarantine = os.path.join(pod, '.quarantine-' + token)
            marker = os.path.join(pod, '.remove-journal')
            initial_marker = os.path.join(pod, '.remove-initial-' + token)
            write_exclusive(initial_marker, json.dumps({'token': token, 'identity': [identity.st_dev, identity.st_ino]}).encode('ascii'))
            os.rename(initial_marker, marker)
            os.rename(workspace, quarantine)
            observed = observe_drain(state, quarantine)
            if observed['status'] != 'drained':
                try:
                    os.rename(quarantine, workspace)
                    os.unlink(marker)
                except OSError:
                    print('quarantine-error:' + json.dumps(quarantine), flush=True)
                    sys.exit(4)
                print('drain-refused:' + json.dumps(observed), flush=True)
                sys.exit(3)
            # Once deletion starts, recovery must not restore a partial workspace.
            next_marker = os.path.join(pod, '.remove-journal-' + token)
            write_exclusive(next_marker, json.dumps({'token': token, 'identity': [identity.st_dev, identity.st_ino], 'deleting': True}).encode('ascii'))
            os.replace(next_marker, marker)
            retire_pod(token)
        else:
            raise ValueError('Unknown bare removal')
    else:
        raise ValueError('Unknown bare filesystem operation')
    return False

def run_management():
    """The helper that mutates also releases, except at a fenced transaction boundary."""
    if operation == 'creation-read':
        # Publication renames a complete stage into this slot. Concurrent
        # removal or replacement can make read_state fail; propagate that
        # uncertainty instead of converting a partial read into absence.
        before = entry(pod)
        if before is not None and name in os.listdir(root):
            # A published receipt commits removal even while the slot keeps its name.
            retiring = any(item.startswith(prefix + 'retired-') and item.endswith('.receipt')
                           for item in os.listdir(root))
            if retiring or entry(os.path.join(pod, '.remove-journal')) is not None:
                print('undecidable')
                return
            pinned = None
            try:
                pinned = os.open(pod, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                held = os.fstat(pinned)
                if (before.st_dev, before.st_ino) != (held.st_dev, held.st_ino):
                    print('undecidable')
                    return
                state = read_state(pod)
                after = entry(pod)
                if after is None or name not in os.listdir(root) or (held.st_dev, held.st_ino) != (after.st_dev, after.st_ino):
                    print('undecidable')
                else:
                    print(json.dumps(state))
            except (FileNotFoundError, ValueError, NotADirectoryError):
                print('undecidable')
            finally:
                if pinned is not None:
                    os.close(pinned)
        return
    if operation == 'list':
        with os.scandir(root) as entries:
            print(json.dumps([item.name for item in entries if item.is_dir(follow_symlinks=False)]))
        return
    continuation = operation in ('finish-restart', 'finish-import')
    if continuation:
        require_holder()
    else:
        try:
            acquire_lock()
        except LockRefused:
            print('lock-refused', flush=True)
            sys.exit(1)
    retained = False
    try:
        if not continuation:
            force = operation == 'remove' and operands and operands[-1] == 'force'
            expected = operands[0][len('expected:'):] if force and operands[0].startswith('expected:') else None
            completed = clean_stage(force, expected)
            if force and completed:
                return
        retained = manage()
    finally:
        if not retained:
            release_lock()

try:
    run_management()
except (JournalError, LockError) as error:
    report_control_error(error)
`;
