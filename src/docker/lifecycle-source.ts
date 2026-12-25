/** Single-attempt Engine mutations inside the scope lock. */
import { imageClassifierSource } from './image-reference.js';
import { cgroupSource } from './cgroup-source.js';
import { templateCreateSource } from './template-create-source.js';
import { scopePrelude } from './scope-source.js';

/** Lifecycle program with scope, transport and locking supplied by the node prelude. @internal */
export const lifecycleOperations = String.raw`
import time, secrets
require(action in ('lifecycle','image-budget'))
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

# Only the mutating request can supply direct proof of a refusal.
acknowledged = False
class AlreadyStarted(Exception):
    pass

def mutate(path,method,payload=b'',expected=204):
    global acknowledged
    try:
        result = read_engine(path,method,payload,expected)
    except HttpError as error:
        if verb=='start' and path.endswith(b'/start') and error.args==(304,):
            raise AlreadyStarted()
        raise
    acknowledged = True
    return result

# Named inventory also reads a summary after start. With no published
# bindings each exposed port contributes one private row. Budget the largest
# port number, longest supported protocol and a separator for every row.
# https://github.com/moby/moby/blob/v27.5.1/container/view.go#L328-L384
port_row_bytes = inspect_size(dict(PrivatePort=65535,Type='sctp'))+1

def create():
    # Resolve the local reference exactly once. Never inherit anonymous storage.
    ref = request['image']
    kind,canonical=image_selector(ref)
    # Always address the full repository. Familiar names lose the distinction
    # between a dotted Hub namespace and a registry of the same spelling.
    image = read_engine(b'/v1.47/images/'+canonical.encode()+b'/json')
    digest = image['Id']
    require(re.fullmatch('sha256:[a-f0-9]{64}',digest))
    # Inspect may silently fall back to an abbreviated ID. Return only
    # matching evidence so aliases cannot overflow the receipt.
    evidence=dict(Id=digest)
    if kind=='id':
        require(canonical==digest)
    else:
        field='RepoTags' if kind=='tag' else 'RepoDigests'
        aliases=image.get(field)
        require(type(aliases) is list)
        entry=next((a for a in aliases if matches_reported_image(a,(kind,canonical))),None)
        require(entry is not None)
        evidence[field]=[entry]
    config = image['Config']
    require(not config.get('Volumes'))
    labels = strings(config.get('Labels') or {})
    require(not any(key.startswith(label) for key in labels))
    # Bind the publication to the opened directory in the create request itself.
    labels.update({label+'state':root_identity(),label+'schema':'1',label+'namespace':namespace,label+'name':name,
                   label+'generation':secrets.token_hex(16),label+'metadata':json.dumps(strings(dict(request['entries'])),ensure_ascii=False,separators=(',',':'))})
    if 'memorySwap' in request:
        labels[label+'memory-swap'] = str(request['memorySwap'])
    plan=request.get('template')
    sig = 'SIGTERM' if plan else 'SIG'+request['signal']
    require(sig in signals)
    body = dict(Image=digest, Labels=labels, StopSignal=sig,
                HostConfig=dict(AutoRemove=False,RestartPolicy=dict(Name='no')))
    if 'cgroupParent' in request:
        require(engine['cgroupDriver']=='systemd' and request['cgroupParent']=='system.slice')
        body['HostConfig']['CgroupParent'] = request['cgroupParent']
    if plan:
        try:
            argv=template_config(plan,config,body,image)
        except Exception:
            unsupported()
    else:
        argv=request['argv']
    if argv=='image':
        argv = (config.get('Entrypoint') or [])+(config.get('Cmd') or [])
    else:
        # Nonempty Cmd prevents image command inheritance.
        body.update(Entrypoint=[''], Cmd=argv)
    require(argv and argv[0])
    # Include inherited labels and configuration, and argv repeated in Path/Args.
    # Leave room for daemon-generated fields and HTTP framing.
    exposed = config.get('ExposedPorts') or {}
    require(type(exposed) is dict)
    inspect_bytes = inspect_size([dict(config,**body),argv])
    summary_bytes = inspect_size(dict(Labels=labels,Command=' '.join(argv),Ports=[]))
    summary_bytes += len(exposed)*port_row_bytes
    fits = fits_metadata(dict(request['entries'])) and max(inspect_bytes,summary_bytes)<=LIMIT//2
    if action=='image-budget':
        return evidence if fits else 'too-large'
    require(fits)
    result = mutate(containers+b'create?name='+(prefix[1:]+name).encode(),
                         b'POST',json.dumps(body).encode(),201)
    ident = result['Id']
    require(re.fullmatch('[a-f0-9]{64}',ident))
    item = inspect(ident,labels)
    require(item['Image']==digest and item['State']['Status']=='created')
    require(item['Config']['StopSignal']==sig and [item['Path']]+(item['Args'] or [])==argv)
    if plan:
        verify_template(item,body,plan)
    return ident

def transition():
    selected = inventory(name).get(name)
    if verb=='create':
        require(selected is None)
        return create()
    ident, labels = selected
    item = inspect(ident,labels)
    status = item['State']['Status']
    # The pinned Engine removes terminal registrations from the container's
    # ExecIDs. A helper's death releases flock without cancelling ExecStart.
    discard = verb in ('forceStop','forceRemove') and request.get('discardPendingExecs') is True
    if verb not in ('pause','resume') and not discard and item['ExecIDs'] not in (None,[]):
        return dict(phase='preflight',reason='pending-exec')
    path = containers+ident.encode()
    if verb in ('remove','forceRemove'):
        force = verb=='forceRemove'
        require(force or status in ('created','exited'))
        query = b'?force=true&v=false' if force else b'?force=false&v=false'
        mutate(path+query,b'DELETE')
        require(name not in inventory(name))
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
        if label+'binds' in labels:
            try:
                check_binds(item['HostConfig'],labels,request.get('bindGrants',[]))
                if status!='paused':
                    targets=[spec['Target'] for spec in item['HostConfig']['Mounts']]
                    snapshot=read_engine(path+b'/export')
                    verify_directories(snapshot,targets)
            except Exception:
                return dict(phase='preflight',reason='bind')
        endpoint,goal = (b'/unpause' if status=='paused' else b'/start'),'running'
    else:
        raise ValueError()
    if verb!='stop':
        mutate(path+endpoint,b'POST')
        require(inspect(ident,labels)['State']['Status']==goal)
        return ident
    return graceful(path+endpoint,ident,labels)

# Interrupt blocked socket reads as well as polling. Never extend the original
# management watchdog, even if an individual grace period is longer.
class GraceExpired(BaseException):
    pass

def expire(*_):
    raise GraceExpired()

def graceful(endpoint,ident,labels):
    duration = request['timeout']
    began = time.monotonic()
    deadline = began+duration
    remaining = signal.getitimer(signal.ITIMER_REAL)[0]
    if duration < remaining:
        signal.signal(signal.SIGALRM,expire)
        signal.setitimer(signal.ITIMER_REAL,max(0.000001,deadline-time.monotonic()))
    mutate(endpoint,b'POST')
    while time.monotonic()<deadline:
        status = inspect(ident,labels)['State']['Status']
        if status=='exited':
            # Accept timely evidence and retire the grace alarm atomically.
            # Disarming alone leaves a signal queued during this window.
            previous = signal.pthread_sigmask(signal.SIG_BLOCK,{signal.SIGALRM})
            try:
                if time.monotonic()>=deadline:
                    raise GraceExpired()
                if duration < remaining:
                    signal.setitimer(signal.ITIMER_REAL,0)
                    if signal.SIGALRM in signal.sigpending():
                        signal.sigwait({signal.SIGALRM})
                    signal.signal(signal.SIGALRM,signal.SIG_DFL)
                    signal.setitimer(signal.ITIMER_REAL,max(0.000001,began+remaining-time.monotonic()))
            finally:
                signal.pthread_sigmask(signal.SIG_SETMASK,previous)
            return ident
        time.sleep(min(0.05,max(0,deadline-time.monotonic())))
    raise GraceExpired()

def outcome():
    try:
        # Reject unbound targets before creating a lock, then select again under it.
        inventory(name)
        with locked(name):
            result = transition()
        if type(result) is dict:
            return result
        return dict(phase='verified',id=result)
    except AlreadyStarted:
        return dict(phase='refused',status=304)
    except (GraceExpired,Exception) as error:
        phase = 'acknowledged' if acknowledged else 'sent' if dispatched else 'preflight'
        return dict(phase=phase,reason='timeout' if isinstance(error,GraceExpired) else 'operation')

`;

/** Every transition reselects by name and verifies the full ID before writing. @internal */
export const lifecycleSource =
  scopePrelude +
  imageClassifierSource +
  cgroupSource +
  templateCreateSource +
  lifecycleOperations +
  String.raw`
reply(create() if action=='image-budget' else outcome())
`;
