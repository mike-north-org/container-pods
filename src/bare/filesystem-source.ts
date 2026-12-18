/** Inline Python source for node-local management. It runs without writing helper files. */

/** Operate on one pod and its journal, with archive operations using a separate staged file. */
export const filesystem = String.raw`
import json
import os
import shutil
import stat
from uuid import uuid4

operation, root, name, *operands = sys.argv[1:]
pod = os.path.join(root, name)
prefix = '.container-pods-' + name + '.'
lock = os.path.join(root, prefix + 'lock')
journal = os.path.join(root, prefix + 'stage')
journal_temp = journal + '-temp'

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

def read_private(path):
    """Read library-owned data without opening foreign links, pipes or devices."""
    def regular(current):
        return stat.S_ISREG(current.st_mode) and current.st_nlink == 1

    if not regular(os.lstat(path)):
        raise ValueError('Invalid bare control file: ' + path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, encoding='utf-8') as stream:
        if not regular(os.fstat(stream.fileno())):
            raise ValueError('Invalid bare control file: ' + path)
        return stream.read()

def write_exclusive(path, data):
    """Create a private control or staging file without replacing an existing entry."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(data)

def read_state(place):
    """Only a real workspace beside a private state file constitutes a pod."""
    directory(place)
    directory(os.path.join(place, 'workspace'))
    return read_private(os.path.join(place, 'state.json'))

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

def plan_stage(parent):
    """Return a unique stage path before any entry exists there."""
    print(json.dumps(os.path.join(parent, prefix + str(uuid4()))))

def record_stage(stage):
    """Publish the complete stage path before creating anything at that path."""
    write_exclusive(journal_temp, json.dumps(stage).encode('ascii'))
    os.replace(journal_temp, journal)

def clean_stage():
    """Recover the exact stage reported by a previous lock holder."""
    if entry(journal_temp) is not None:
        os.unlink(journal_temp)
    if entry(journal) is not None:
        erase(json.loads(read_private(journal)))
        os.unlink(journal)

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

def create_archive(stage):
    """Write a plain PAX tar with file metadata and symbolic link payloads."""
    import tarfile

    workspace = os.path.join(pod, 'workspace')
    verify_archive_entries(workspace)
    with tarfile.open(stage, 'w', format=tarfile.PAX_FORMAT, dereference=False) as archive:
        archive.add(workspace, arcname='workspace')
        archive.add(os.path.join(pod, 'state.json'), arcname='state.json')

def member_path(name):
    """Only the saved state and paths within the workspace belong in an archive."""
    parts = name.split('/')
    if name != 'state.json' and (
        parts[0] != 'workspace' or any(part in ('', '.', '..') for part in parts)
    ):
        raise ValueError('Invalid bare archive path: ' + name)
    return parts

def extract_archive(source, stage):
    """Extract data into an empty stage before making any symlink observable."""
    import tarfile

    members = {}
    metadata = []
    links = []
    with tarfile.open(source, 'r:', errorlevel=2) as archive:
        for member in archive:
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

if not os.path.isdir(root):
    raise ValueError('Invalid bare root')

match operation:
    case 'lock':
        try:
            write_exclusive(lock, operands[0].encode('ascii'))
        except FileExistsError:
            sys.stdout.write('busy')
    case 'unlock':
        try:
            holder = read_private(lock)
        except FileNotFoundError:
            holder = None
        if holder == operands[0]:
            os.unlink(lock)
    case 'clean-stage':
        clean_stage()
    case 'read':
        # Case-insensitive lookup must still use the name actually in inventory.
        if entry(pod) is not None and name in os.listdir(root):
            print(json.dumps(read_state(pod)))
    case 'list':
        with os.scandir(root) as entries:
            print(json.dumps([item.name for item in entries if item.is_dir(follow_symlinks=False)]))
    case 'plan-pod':
        absent(pod)
        if operands:
            image = operands[0]
            directory(image)
            if contains(image, root):
                raise ValueError('Image contains the bare root')
        plan_stage(root)
    case 'stage-pod':
        stage, = operands
        absent(stage)
        record_stage(stage)
        os.mkdir(stage, 0o700)
    case 'copy':
        stage, image = operands
        shutil.copytree(image, os.path.join(stage, 'workspace'), symlinks=True)
    case 'read-stage':
        stage, = operands
        if set(os.listdir(stage)) != {'state.json', 'workspace'}:
            raise ValueError('Invalid bare archive layout')
        verify_archive_entries(os.path.join(stage, 'workspace'))
        sys.stdout.write(read_state(stage))
    case 'write':
        place, = operands
        directory(place)
        temp = os.path.join(place, '.state-' + str(uuid4()))
        try:
            write_exclusive(temp, sys.stdin.buffer.read())
            os.replace(temp, os.path.join(place, 'state.json'))
        finally:
            if entry(temp) is not None:
                os.unlink(temp)
    case 'publish-pod':
        publish_pod(operands[0])
    case 'sample':
        sample_workspace(os.path.join(pod, 'workspace'))
    case 'plan-archive':
        plan_stage(archive_parent(operands[0]))
    case 'stage-archive':
        stage, = operands
        absent(stage)
        record_stage(stage)
        write_exclusive(stage, b'')
    case 'create-archive':
        create_archive(operands[0])
    case 'extract-archive':
        stage, source = operands
        extract_archive(source, stage)
    case 'publish-archive':
        stage, archive = operands
        os.replace(stage, os.path.join(archive_parent(archive), os.path.basename(archive)))
    case 'remove':
        erase(pod)
    case _:
        raise ValueError('Unknown bare filesystem operation')
`;
