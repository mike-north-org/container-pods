/** Paired memory updates and descriptor-relative Linux cgroup observations. */
import { initSource } from './init-source.js';
import { scopePrelude } from './scope-source.js';

/**
 * Hold the scope lock from reselection through both readbacks. The trusted
 * host owns procfs, the unified root and the daemon's cgroup namespace.
 * @see https://docs.kernel.org/admin-guide/cgroup-v2.html
 * @see https://docs.docker.com/engine/containers/runmetrics/
 * @internal
 */
export const memorySource =
  scopePrelude +
  initSource +
  String.raw`
from contextlib import ExitStack
require(action=='memory')
name = request['name']
memory = request['memory']
choice = request['memorySwap']
total = -1 if choice=='unlimited' else choice
wanted = (memory,total)
limits = (str(memory),'max' if total==-1 else str(total-memory))
directory_flags = os.O_DIRECTORY|os.O_NOFOLLOW|os.O_RDONLY

def mount(fd):
    # fdinfo identifies bind mounts even when their device numbers agree.
    with open('/proc/self/fdinfo/'+str(fd),'rb') as info:
        return re.search(rb'^mnt_id:\s*([0-9]+)$',info.read(4096),re.M)[1]

def read_at(parent,key):
    fd = os.open(key,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=parent)
    try:
        require(mount(parent)==mount(fd))
        with os.fdopen(fd,'rb',closefd=False) as stream:
            data = stream.read(8193)
        require(len(data)<=8192)
        return data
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
    except FileNotFoundError:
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
                return None,None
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

def version(selected):
    ident = selected[0]
    item = read_engine(b'/v1.47/containers/'+ident.encode()+b'/json')
    # Moby may resolve a vanished full ID as another container's name.
    # Do not evaluate that container's authority before locked reselection.
    require(item['Id']==ident)
    require(checked(item)==(name,selected))
    state = item['State']
    status = state['Status']
    require(status in ('created','exited','running','paused','restarting'))
    require(state['Running'] is (status in ('running','paused','restarting')))
    require(state['Paused'] is (status=='paused'))
    require(state['Dead'] is False and state['Restarting'] is (status=='restarting'))
    pid,stamp = state['Pid'],state['StartedAt']
    require(type(pid) is int and valid(stamp))
    if status in ('running','paused'):
        require(pid>0 and not stamp.startswith('0001-'))
    host = item['HostConfig']
    parent = host.get('CgroupParent')
    runtime = host.get('Runtime')
    stored = host['Memory'],host['MemorySwap']
    require(all(type(v) is int and -1<=v<2**53 for v in stored))
    return (status,pid,stamp,parent,runtime),stored

def classify(ack,stored,live,stable,running):
    if stored!=wanted:
        return 'persistence'
    if not stable:
        return 'uncertain'
    if not ack:
        return 'uncertain-stored'
    if any(actual is not None and actual!=target for actual,target in zip(live,limits)):
        return 'contradiction'
    return 'enforced' if running and live==limits else 'stored'

diagnostic = None

def change(selected,prior):
    if inventory(name).get(name)!=selected or selected is None:
        return 'conflict'
    if prior is None:
        return 'preflight'
    ident,labels = selected
    if labels.get(label+'memory-swap')!=str(choice):
        return 'unsupported'
    run,old = prior
    if run[0]=='restarting':
        return 'conflict'
    if run[4] not in (None,'','runc'):
        return 'unsupported'
    # Engine info cannot establish the effective daemon-wide cgroup-parent.
    # Init can exit between the last inspect and POST. Every write must
    # prove the next start's placement as well as any existing task's leaf.
    if engine['cgroupDriver']!='systemd' or run[3]!='system.slice':
        return 'unsupported'
    if old!=(0,0) and old[1]!=total:
        return 'unsupported'
    restriction = False
    failed = False
    try:
        restriction = None in live_pair(ident,None)
        if not restriction and run[0] in ('running','paused'):
            existing = live_pair(ident,run[1])
            restriction = None in existing or (total==-1 and existing[1]!='max')
    except Exception:
        failed = True
    # Engine has no conditional update. Exclusive ownership and the shared
    # lock exclude cooperating writers, with a final check for observed drift.
    # Confirmed drift takes precedence. Failed observation cannot erase
    # a restriction already established by a controller or placement check.
    try:
        if inventory(name).get(name)!=selected:
            return 'conflict'
        current = version(selected)
    except (Replacement,PeerLost):
        raise
    except Exception:
        if restriction:
            check_daemon()
            return 'unsupported'
        return 'preflight'
    if current!=prior:
        return 'conflict'
    if failed:
        return 'preflight'
    if restriction:
        return 'unsupported'
    ack = False
    try:
        body = json.dumps(dict(Memory=memory,MemorySwap=total)).encode()
        response = read_engine(b'/v1.47/containers/'+ident.encode()+b'/update',b'POST',body)
        ack = response['Warnings'] in (None,[])
    except HttpError as error:
        # Only the mutation's own response may supply a diagnostic.
        global diagnostic
        diagnostic = error.message
    except Exception:
        if not dispatched:
            raise
    # A rejected or interrupted update can leave only one half changed.
    # Attempt independent readbacks even after errors. Never retry or undo.
    observed = None
    stored = None
    live = (None,None)
    stable = False
    try:
        observed,stored = version(selected)
        stable = observed==run
    except Exception:
        pass
    if observed is not None and observed[0] in ('running','paused'):
        try:
            live = live_pair(ident,observed[1])
        except Exception:
            pass
    try:
        final = version(selected)
        stable = stable and final==(run,stored) and inventory(name).get(name)==selected
    except Exception:
        stable = False
    return classify(ack,stored,live,stable,run[0]=='running')

def apply():
    page = os.sysconf('SC_PAGE_SIZE')
    # On these 64-bit kernels every safe-integer byte count is below
    # PAGE_COUNTER_MAX pages. Avoid unverified 32-bit max sentinels.
    if os.uname().machine not in ('x86_64','aarch64'):
        return 'unsupported'
    if (engine['memoryLimit'] is not True or engine['swapLimit'] is not True or
            memory<6*1024*1024 or memory%page or
            (total!=-1 and (total<memory or total%page))):
        return 'unsupported'
    try:
        selected = inventory(name).get(name)
    except Exception:
        # Name inspect and the label index may straddle replacement. A fresh
        # locked lookup can establish conflict, never authorize a write.
        with locked(name):
            inventory(name)
            return 'preflight'
    try:
        prior = version(selected) if selected else None
    except Exception:
        # A full-ID inspect can lose the race with removal. Let locked
        # selection distinguish replacement from a failed snapshot.
        prior = None
    with locked(name):
        return change(selected,prior)

try:
    result = apply()
except Exception:
    result = 'uncertain' if dispatched else 'preflight'
reply(result if diagnostic is None else dict(status=result,providerDiagnostic=diagnostic))
`;
