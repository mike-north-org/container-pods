/** Node-local critical sections for Docker inventory and private metadata. */
import { engineSource } from './engine-source.js';
import { imageClassifierSource } from './image-reference.js';

/** Shared Engine preflight and stable locks for metadata, lifecycle and exec writes. @internal */
export const scopePrelude =
  engineSource +
  imageClassifierSource +
  String.raw`
import fcntl, hashlib, secrets, struct, time
from urllib.parse import quote
from contextlib import contextmanager

require(request['operation']=='scope')
action = request['action']
namespace = request['namespace']
writing = action in ('build','build-preview','metadata','lifecycle','admission','memory')
dispatched = False
root = request['stateDirectory']
peer = None
directory = None

def unsupported():
    require(not dispatched)
    # Failure to establish a memory snapshot cannot prove a restriction.
    if action=='memory':
        reply('preflight')
        sys.exit(0)
    reply(dict(phase='preflight',reason='unsupported') if action in ('lifecycle','admission') else 'unsupported')
    sys.exit(0)

class PeerLost(Exception):
    pass

def verify_peer(client):
    # A pinned proc directory ceases to resolve exe on process death, even on PID reuse.
    global peer
    pinned = peer is not None
    if not writing and action!='image-budget' and not (action=='samples' and request.get('dockerd')):
        return
    try:
        require(sys.platform=='linux')
        pid, uid, _ = struct.unpack('3i',client.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
        require(pid>0 and uid==0)
        if peer is None:
            binary = request['dockerd']
            require(os.path.basename(binary)=='dockerd')
            trusted = os.stat(binary,follow_symlinks=False)
            require(stat.S_ISREG(trusted.st_mode) and trusted.st_uid==0 and not trusted.st_mode & 0o022)
            peer = (pid,os.open('/proc/'+str(pid),os.O_DIRECTORY|os.O_NOFOLLOW),trusted)
        require(peer[0]==pid and os.path.samestat(peer[2],os.stat('exe',dir_fd=peer[1])))
        for kind in ('user','pid'):
            require(os.path.samestat(os.stat('/proc/self/ns/'+kind),os.stat('ns/'+kind,dir_fd=peer[1])))
    except (OSError,AttributeError,ValueError,TypeError,KeyError):
        # Losing a previously verified daemon invalidates the memory snapshot.
        if action=='memory' and pinned:
            raise PeerLost()
        unsupported()

def verify_root(info):
    # Pin the supplied directory before comparing it with immutable container labels.
    global directory
    try:
        if writing:
            require(info['OSType']=='linux' and info['CgroupVersion']=='2' and info['DefaultRuntime']=='runc')
            require('desktop' not in info['OperatingSystem'].lower())
            require(type(info['SecurityOptions']) is list and all('rootless' not in x for x in info['SecurityOptions']))
        flags = os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
        directory = os.open('/',flags)
        for component in root[1:].split('/'):
            parent = os.fstat(directory)
            require(parent.st_uid in (0,os.geteuid()) and not parent.st_mode & 0o022)
            child = os.open(component,flags,dir_fd=directory)
            os.close(directory)
            directory = child
        private(directory, True)
    except (OSError,AttributeError,ValueError,TypeError,KeyError):
        unsupported()

def private(fd, folder=False):
    info = os.fstat(fd)
    require(info.st_uid==os.geteuid())
    if folder:
        require(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode)==0o700)
    else:
        require(stat.S_ISREG(info.st_mode) and info.st_nlink==1 and stat.S_IMODE(info.st_mode)==0o600)
# A direct frame must pass the same image boundary as the public API before
# even opening the daemon socket. Other lifecycle verbs carry no image.
if action=='image-budget' or (action=='lifecycle' and (request.get('verb')=='create' or 'image' in request)):
    if not is_image_id(request.get('image')):
        unsupported()
engine = inspect_engine()
if engine['status']!='observed':
    unsupported()
if engine['id']!=request['daemonId']:
    # A verified different Engine conclusively denies the requested scope.
    if action=='memory':
        reply('unsupported')
        sys.exit(0)
    unsupported()
partition = hashlib.sha256(engine['id'].encode()).hexdigest()

# A grant or an earlier lookup cannot select a publication on behalf of
# the lock holder. Every identity-bound operation passes through this gate.
locked_name = None
class Replacement(Exception):
    pass

@contextmanager
def locked(name):
    global locked_name
    mismatch = None
    with name_lock(name) as acquired:
        if 'expected' in request:
            require(acquired)
        locked_name = name if acquired else None
        try:
            yield acquired
        except Replacement as error:
            mismatch = error
        finally:
            locked_name = None
    # A lockless reader must exclude first-writer overlap before reporting
    # a mismatch, just as it must before reporting a successful observation.
    if mismatch is not None:
        actual, = mismatch.args
        if action=='memory':
            reply('conflict')
        elif action in ('lifecycle','admission'):
            reply(dict(phase='preflight',replaced=actual))
        else:
            reply(dict(replaced=actual))
        sys.exit(0)

# Compare the very selection the operation consumes. Pre-lock probes and
# post-delete checks do not describe the target of a pending write.
def selection(target,selected):
    if target==locked_name and not dispatched and 'expected' in request:
        actual = selected[0] if selected else None
        if actual!=request['expected']:
            raise Replacement(actual)
    return {} if selected is None else {target:selected}

# Readers that started without a lock must exclude first-writer overlap.
@contextmanager
def name_lock(name):
    key = partition+'.'+namespace.encode().hex()+'.'+name.encode().hex()
    path = hashlib.sha256(key.encode()).hexdigest()+'.lock'
    flags = os.O_NOFOLLOW | os.O_NONBLOCK
    try:
        fd = os.open(path, flags | (os.O_RDWR | os.O_CREAT if writing else os.O_RDONLY),
                     0o600, dir_fd=directory)
    except FileNotFoundError:
        require(not writing)
        yield True
        try:
            os.stat(path,dir_fd=directory,follow_symlinks=False)
        except FileNotFoundError:
            return
        raise ValueError()
    try:
        private(fd)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX if writing else
                       fcntl.LOCK_SH | (fcntl.LOCK_NB if action=='pending' and 'expected' not in request else 0))
        except BlockingIOError:
            require(action=='pending')
            yield False
            return
        yield True
    finally:
        os.close(fd)

def strings(data):
    require(type(data) is dict and all(type(v) is str for v in data.values()))
    return data

def compact(value):
    return json.dumps(value,ensure_ascii=False,separators=(',',':'))

def inspect_size(value):
    # Go's JSON encoder may escape HTML characters and line separators.
    return len(re.sub('[<>&\u2028\u2029]',lambda _: 'x'*6,compact(value)).encode())

def fits_metadata(data):
    # Same bound as the caller, repeated under lock after merging any newer overrides.
    return max(inspect_size(compact(data)),len(compact(list(data.items())).encode()))<=LIMIT//2

def overrides(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except FileNotFoundError:
        return {}
    with os.fdopen(fd,'rb') as stream:
        private(fd)
        return strings(decode(stream.read()))

def publish(path, data):
    # Only sibling replacement publishes. Neither a lost receipt nor a failed
    # directory sync authorizes replay or restoration of an older value.
    for sibling in os.listdir(directory):
        if re.fullmatch(re.escape(path)+r'\.[a-f0-9]{32}\.tmp',sibling):
            stale = os.open(sibling,os.O_RDONLY|os.O_NONBLOCK|os.O_NOFOLLOW,dir_fd=directory)
            try:
                private(stale)
                os.unlink(sibling,dir_fd=directory)
            finally:
                os.close(stale)
    temp = path+'.'+secrets.token_hex(16)+'.tmp'
    fd = os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=directory)
    try:
        with os.fdopen(fd,'wb') as stream:
            private(fd)
            stream.write(json.dumps(data,ensure_ascii=False).encode())
            stream.flush()
            os.fsync(fd)
        os.replace(temp,path,src_dir_fd=directory,dst_dir_fd=directory)
        temp = None
        os.fsync(directory)
    finally:
        if temp is not None:
            os.unlink(temp,dir_fd=directory)

prefix = '/cp.'+namespace+'.'
label = 'org.container-pods.'

def root_identity():
    st = os.fstat(directory)
    return str(st.st_dev)+':'+str(st.st_ino)

def checked(item):
    ident = item['Id']
    labels = strings(item['Config']['Labels'])
    binding = labels.get(label+'state')
    if binding is None:
        if writing:
            unsupported()
    elif binding!=root_identity():
        unsupported()
    name = labels[label+'name']
    require(re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?',name))
    require(item['Name']==prefix+name and labels[label+'namespace']==namespace)
    require(labels[label+'schema']=='1' and re.fullmatch('[a-f0-9]{32}',labels[label+'generation']))
    require(re.fullmatch('[a-f0-9]{64}',ident))
    return name,(ident,labels)

def summaries(filters):
    encoded = quote(json.dumps(filters),safe='').encode()
    return read_engine(b'/v1.47/containers/json?all=1&filters='+encoded)

def inventory(target=None):
    # Registered aliases are hints only. Canonical ownership comes from inspect.
    claims = [label+'namespace='+namespace]
    if target is not None:
        try:
            item = read_engine(b'/v1.47/containers/'+(prefix[1:]+target).encode()+b'/json')
        except HttpError as error:
            if error.args!=(404,):
                raise
            item = None
        rows = summaries({'label':claims+[label+'name='+target]})
        if item is None:
            require(not rows)
            return selection(target,None)
        name,selected = checked(item)
        require(name==target and [row['Id'] for row in rows]==[selected[0]])
        return selection(target,selected)
    found = {}
    seen = set()
    for filters in ({'label':claims},{'name':['^'+re.escape(prefix)]}):
        for row in summaries(filters):
            ident = row['Id']
            require(re.fullmatch('[a-f0-9]{64}',ident))
            if ident in seen:
                continue
            seen.add(ident)
            item = read_engine(b'/v1.47/containers/'+ident.encode()+b'/json')
            require(item['Id']==ident)
            if 'name' in filters and not item['Name'].startswith(prefix):
                continue
            name,selected = checked(item)
            require(name not in found)
            found[name] = selected
    return found

def observe(name, expected=None, preflight=False):
    from contextlib import nullcontext
    with (nullcontext(True) if preflight else locked(name)) as acquired:
        if not acquired:
            # Contention alone does not establish the selected container's binding.
            inventory(name)
            return True
        selected = inventory(name).get(name)
        require(expected is None or selected==expected)
        if selected is None:
            if preflight and 'expected' in request:
                return None
            require(not writing)
            return False if action=='pending' else None
        ident, labels = selected
        item = read_engine(b'/v1.47/containers/'+ident.encode()+b'/json')
        require(item['Id']==ident and item['Name']==prefix+name and item['Config']['Labels']==labels)
        state = item['State']
        status = state['Status']
        require(type(status) is str and status.strip())
        flags = [state[k] for k in ('Running','Paused','Restarting','Dead')]
        require(all(type(flag) is bool for flag in flags))
        if status in ('running','created','exited','paused','restarting','dead'):
            require(flags==[status in ('paused','running','restarting'),status=='paused',
                            status=='restarting',status=='dead'])
        if action=='identity':
            return ident
        if action=='pending':
            require(status in ('running','created','exited','paused','restarting','dead','removing'))
            return status in ('restarting','removing')
        initial = strings(decode(labels[label+'metadata'].encode()))
        path = partition+'.'+ident+'.json'
        # Legacy containers expose only their immutable baseline, never arbitrary local files.
        # Token resolution cannot be forged or obscured by a later override.
        merged = action!='creation' or 'entries' in request
        changes = overrides(path) if merged and label+'state' in labels else {}
        if preflight:
            return selected
        if writing:
            # Recheck inside the writer lock even after caller-side admission.
            patch = dict(request['entries'])
            require(all(key not in initial or initial[key]==value for key,value in patch.items()))
            changes.update({key:value for key,value in patch.items() if key not in initial})
            require(fits_metadata({**changes,**initial}))
            publish(path, changes)
            return True
        # Creation pairs form an immutable prefix, even with stale override files.
        pairs = list(initial.items()) + [(k,v) for k,v in changes.items() if k not in initial]
        return dict(name=name, instanceId=ident, rawStatus=status, metadata=pairs, creationCount=len(initial))

`;

/** Inventory reads and authorized metadata merges share the name lock. @internal */
export const scopeSource =
  scopePrelude +
  String.raw`
if action=='list':
    try:
        reply([observe(name, row) for name,row in inventory().items()])
    except ResponseLimit:
        reply('inventory-limit')
else:
    require(action in ('get','creation','pending','identity','metadata'))
    expected = None
    if writing:
        try:
            expected = observe(request['name'],preflight=True)
        except Exception:
            reply('failed')
            sys.exit(0)
    reply(observe(request['name'],expected))
`;
