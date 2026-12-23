/** Node-local critical sections for Docker inventory and private metadata. */
import { engineSource } from './engine-source.js';

/** Never mutate Engine here. Only an authorized metadata merge creates files. @internal */
export const scopeSource =
  engineSource +
  String.raw`
import fcntl, hashlib, tempfile
from contextlib import contextmanager

require(request['operation']=='scope')
action = request['action']
namespace = request['namespace']
engine = inspect_engine()
require(engine['status']=='observed' and engine['id']==request['daemonId'])
writing = action=='metadata'
if writing:
    require(request['exclusive'] is True and sys.platform=='linux')
    require(engine['os']=='linux' and engine['cgroupVersion']=='2' and engine['runtime']=='runc')
    require(type(engine['securityOptions']) is list)
    require(all('rootless' not in item for item in engine['securityOptions']))
    require('desktop' not in request['socket'].lower())

# The caller supplies a stable private root outside guest reach. Reject aliases.
root = request['stateDirectory']
require(os.path.realpath(root, strict=True)==root)
directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
def private(fd, folder=False):
    info = os.fstat(fd)
    require(info.st_uid==os.geteuid())
    if folder:
        require(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode)==0o700)
    else:
        require(stat.S_ISREG(info.st_mode) and info.st_nlink==1 and stat.S_IMODE(info.st_mode)==0o600)
private(directory, True)
partition = hashlib.sha256(engine['id'].encode()).hexdigest()

# Readers never prepare state. A missing lock linearizes before the first
# writer. Atomic replacement means even that reader cannot see partial bytes.
@contextmanager
def locked(name):
    key = partition+'.'+namespace.encode().hex()+'.'+name.encode().hex()
    path = hashlib.sha256(key.encode()).hexdigest()+'.lock'
    flags = os.O_NOFOLLOW | os.O_NONBLOCK
    try:
        fd = os.open(path, flags | (os.O_RDWR | os.O_CREAT if writing else os.O_RDONLY),
                     0o600, dir_fd=directory)
    except FileNotFoundError:
        require(not writing)
        yield True
        return
    try:
        private(fd)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX if writing else
                       fcntl.LOCK_SH | (fcntl.LOCK_NB if action=='pending' else 0))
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
    fd, temp = tempfile.mkstemp(dir=root)
    try:
        with os.fdopen(fd,'wb') as stream:
            private(fd)
            stream.write(json.dumps(data,ensure_ascii=False).encode())
            stream.flush()
            os.fsync(fd)
        os.replace(temp,path,dst_dir_fd=directory)
        temp = None
        os.fsync(directory)
    finally:
        if temp is not None:
            os.unlink(temp)

prefix = '/cp.'+namespace+'.'
label = 'org.container-pods.'

def inventory(target=None):
    # Include stopped places and foreign collisions. Never interpret a regex
    # filter or a partial ID match as proof of ownership or absence.
    found = {}
    ids = set()
    for row in read_engine(b'/v1.47/containers/json?all=1'):
        names = row['Names']
        require(type(names) is list and names and all(type(n) is str and n.startswith('/') for n in names))
        labels = row['Labels']
        labels = {} if labels is None else strings(labels)
        physical = prefix+target if target else prefix
        matches = [n for n in names if (n==physical if target else n.startswith(prefix))]
        claimed = labels.get(label+'namespace')==namespace
        if not matches and not (claimed and (not target or labels.get(label+'name')==target)):
            continue
        name = labels[label+'name']
        require(claimed and matches==[prefix+name] and names[0]==prefix+name)
        require(re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?',name))
        require(labels[label+'schema']=='1' and re.fullmatch('[a-f0-9]{32}',labels[label+'generation']))
        ident = row['Id']
        require(re.fullmatch('[a-f0-9]{64}',ident) and ident not in ids and name not in found)
        ids.add(ident)
        found[name] = (ident,labels)
    return found

def observe(name, expected=None):
    with locked(name) as acquired:
        if not acquired:
            return True
        selected = inventory(name).get(name) if expected is None else expected
        if selected is None:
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
        if action=='pending':
            require(status in ('running','created','exited','paused','restarting','dead','removing'))
            return status in ('restarting','removing')
        initial = strings(decode(labels[label+'metadata'].encode()))
        path = partition+'.'+ident+'.json'
        changes = overrides(path)
        if writing:
            changes.update(dict(request['entries']))
            publish(path, changes)
            return True
        initial.update(changes)
        return dict(name=name, instanceId=ident, rawStatus=status, metadata=list(initial.items()))

if action=='list':
    reply([observe(name, row) for name,row in inventory().items()])
else:
    require(action in ('get','pending','metadata'))
    reply(observe(request['name']))
`;
