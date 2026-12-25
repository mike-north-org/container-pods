/** Descriptor-bound cgroup evidence shared by initial placement and subsequent updates. */
import { initSource } from './init-source.js';

/** A stopped pod can prove parent controls, never a live leaf. @internal */
export const cgroupSource =
  initSource +
  String.raw`
from contextlib import ExitStack
directory_flags = os.O_DIRECTORY|os.O_NOFOLLOW|os.O_RDONLY

def mount(fd):
    # fdinfo identifies bind mounts even when their device numbers agree.
    with open('/proc/self/fdinfo/'+str(fd),'rb') as info:
        return re.search(rb'^mnt_id:\s*([0-9]+)$',info.read(4096),re.M)[1]

def read_at(parent,key):
    fd = os.open(key,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=parent)
    try:
        # Once open succeeds, missing fdinfo cannot establish absence of the
        # control. Losing mount evidence also invalidates a live readback.
        try:
            require(mount(parent)==mount(fd))
        except (OSError,ValueError) as error:
            raise RuntimeError('Unverified descriptor mount') from error
        with os.fdopen(fd,'rb',closefd=False) as stream:
            data = stream.read(8193)
        require(len(data)<=8192)
        return data
    except FileNotFoundError as error:
        # Only the initial open can prove a missing directory entry.
        raise RuntimeError('Opened file disappeared') from error
    finally:
        os.close(fd)

def proc_snapshot(proc):
    # Field 22 follows a parenthesized comm that can itself contain ')'.
    start = read_at(proc,'stat').rsplit(b') ',1)[1].split()[19]
    require(start.isdigit())
    return start,read_at(proc,'cgroup')

# Missing controls are provisional until the enclosing probe revalidates
# the daemon, directory and (for a live leaf) the process that owns it.
def controller(leaf,key):
    try:
        raw = read_at(leaf,key)
        require(re.fullmatch(rb'(max|[0-9]+)\n',raw))
        return raw[:-1].decode('ascii')
    except (FileNotFoundError,ProcessLookupError) as error:
        if dispatched or isinstance(error,ProcessLookupError):
            raise
        return None
    except (OSError,ValueError):
        # A partial post-write read must not hide the other file's mismatch.
        if not dispatched:
            raise
        return None

def check_daemon():
    # The proc directory pinned at peer verification cannot follow PID reuse.
    require(os.path.samestat(peer[2],os.stat('exe',dir_fd=peer[1])))
    for process in ('1',str(peer[0])):
        require(os.path.samestat(os.stat('/proc/self/ns/cgroup'),os.stat('/proc/'+process+'/ns/cgroup')))

def live_pair(ident,pid):
    # Pin the process and exact host leaf. Reject delegated roots, extra
    # unified mounts and every mount crossing below the verified root.
    # A private cgroup namespace can expose a different apparent root.
    check_daemon()
    with ExitStack() as stack:
        def folder(part,parent=None):
            fd = os.open(part,directory_flags,dir_fd=parent)
            stack.callback(os.close,fd)
            return fd
        if pid is None:
            # Stopped tasks have no leaf. Inspect the current runtime parent
            # rather than relying on daemon startup capability flags.
            # Only an explicitly selected system.slice reaches this branch.
            parts = ['system.slice']
        else:
            handle = os.pidfd_open(pid)
            stack.callback(os.close,handle)
            require(alive(handle,pid,ident))
            proc = folder(str(pid),folder('/proc'))
            identity = proc_snapshot(proc)
            candidates = [['docker',ident],['system.slice','docker-'+ident+'.scope']]
            matches = [p for p in candidates if identity[1]==('0::/'+'/'.join(p)+'\n').encode()]
            if not matches:
                raise ValueError()
            parts, = matches
        with open('/proc/self/mountinfo','rb') as info:
            row, = [line.split() for line in info if b' - cgroup2 ' in line]
        require(row[3:5]==[b'/',b'/sys/fs/cgroup'])
        def hierarchy():
            leaf = folder('cgroup',folder('fs',folder('/sys')))
            require(mount(leaf)==row[0])
            for part in parts:
                leaf = folder(part,leaf)
                require(mount(leaf)==row[0])
            return leaf
        leaf = hierarchy()
        memory_value = controller(leaf,'memory.max')
        # Stop on a missing preflight control. After a write always look for
        # a contradictory value in the other half of the pair.
        swap_value = controller(leaf,'memory.swap.max') if dispatched or memory_value is not None else None
        pair = memory_value,swap_value
        if pid is None and None not in pair:
            if b'memory' not in read_at(leaf,'cgroup.subtree_control').split():
                pair = None,None
        require(os.path.samestat(os.fstat(leaf),os.fstat(hierarchy())))
        if pid is not None:
            require(proc_snapshot(proc)==identity and alive(handle,pid,ident))
        check_daemon()
        return pair

`;
