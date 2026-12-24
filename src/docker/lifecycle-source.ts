/** Single-attempt Engine mutations inside the scope lock. */
import { scopePrelude } from './scope-source.js';

/** Every transition reselects by name and verifies the full ID before writing. @internal */
export const lifecycleSource =
  scopePrelude +
  String.raw`
import time, secrets
require(action=='lifecycle')
name, verb = request['name'], request['verb']
signals = {'SIGTERM','SIGINT','SIGHUP','SIGQUIT','SIGUSR1','SIGUSR2'}
containers = b'/v1.47/containers/'

def inspect(ident, labels):
    item = read_engine(containers+ident.encode()+b'/json')
    require(item['Name']==prefix+name and item['Id']==ident)
    require(item['Config']['Labels']==labels)
    state = item['State']
    status = state['Status']
    require(status in ('running','paused','created','exited'))
    require(state['Running'] is (status in ('running','paused')))
    require(state['Paused'] is (status=='paused'))
    require(state['Dead'] is False and state['Restarting'] is False)
    return item

def create():
    # Resolve the local reference exactly once. Never inherit anonymous storage.
    ref = request['image']
    image = read_engine(b'/v1.47/images/'+ref.encode()+b'/json')
    digest = image['Id']
    require(re.fullmatch('sha256:[a-f0-9]{64}',digest))
    if ref.startswith('sha256:'):
        require(ref==digest)
    config = image['Config']
    require(not config.get('Volumes'))
    labels = strings(config.get('Labels') or {})
    require(not any(key.startswith(label) for key in labels))
    # Bind the publication to the opened directory in the create request itself.
    labels.update({label+'state':root_identity(),label+'schema':'1',label+'namespace':namespace,label+'name':name,
                   label+'generation':secrets.token_hex(16),label+'metadata':'{}'})
    sig = 'SIG'+request['signal']
    require(sig in signals)
    body = dict(Image=digest, Labels=labels, StopSignal=sig,
                HostConfig=dict(AutoRemove=False,RestartPolicy=dict(Name='no')))
    argv = request['argv']
    if argv=='image':
        argv = (config.get('Entrypoint') or [])+(config.get('Cmd') or [])
    else:
        # Nonempty Cmd prevents image command inheritance.
        body.update(Entrypoint=[''], Cmd=argv)
    require(argv and argv[0])
    result = read_engine(containers+b'create?name='+(prefix[1:]+name).encode(),
                         b'POST',json.dumps(body).encode(),201)
    ident = result['Id']
    require(re.fullmatch('[a-f0-9]{64}',ident))
    item = inspect(ident,labels)
    require(item['Image']==digest and item['State']['Status']=='created')
    require(item['Config']['StopSignal']==sig and [item['Path']]+(item['Args'] or [])==argv)
    return ident

def transition():
    selected = inventory(name).get(name)
    if verb=='create':
        require(selected is None)
        return create()
    actual = selected[0] if selected else None
    if 'expected' in request and request['expected']!=actual:
        return dict(replaced=actual)
    ident, labels = selected
    item = inspect(ident,labels)
    status = item['State']['Status']
    path = containers+ident.encode()
    if verb in ('remove','forceRemove'):
        force = verb=='forceRemove'
        require(force or status in ('created','exited'))
        query = b'?force=true&v=false' if force else b'?force=false&v=false'
        read_engine(path+query,b'DELETE',expected=204)
        require(name not in inventory(name))
        if label+'state' not in labels:
            return ident
        try:
            os.unlink(partition+'.'+ident+'.json',dir_fd=directory)
        except FileNotFoundError:
            pass
        os.fsync(directory)
        return ident
    if verb in ('stop','forceStop'):
        # Never use timed Engine stop/restart, which can send SIGKILL.
        force = verb=='forceStop'
        require(status=='running' or (force and status=='paused'))
        sig = item['Config']['StopSignal']
        require(sig in signals)
        endpoint = b'/kill?signal='+(b'SIGKILL' if force else sig.encode())
        goal = 'exited'
    elif verb=='pause':
        require(status=='running')
        endpoint,goal = b'/pause','paused'
    elif verb in ('resume','start'):
        require(status=='paused' or (verb=='start' and status in ('created','exited')))
        endpoint,goal = (b'/unpause' if status=='paused' else b'/start'),'running'
    else:
        raise ValueError()
    deadline = time.monotonic()+request.get('timeout',0)
    read_engine(path+endpoint,b'POST',expected=204)
    while inspect(ident,labels)['State']['Status']!=goal:
        require(verb=='stop' and time.monotonic()<deadline)
        time.sleep(min(0.05,max(0,deadline-time.monotonic())))
    return ident

# Reject a foreign root before creating a lock. Repeat selection under the lock.
inventory(name)
with locked(name):
    reply(transition())
`;
