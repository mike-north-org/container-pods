/** Attached Engine admission within the same lock domain as lifecycle transitions. */
import { attachmentSource } from './attachment-source.js';
import { scopePrelude } from './scope-source.js';

/**
 * Hold the lock through live admission or verified fast exit. Only
 * independent terminal evidence and a structurally valid stream yield a guest result.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 * @internal
 */
export const admissionSource =
  scopePrelude +
  attachmentSource +
  String.raw`
from contextlib import ExitStack
require(action in ('admission','run'))
outputs = [bytearray(),bytearray()]
name = request['name']

def running(selected, context=None):
    # The publication ID survives restart. The init process and start timestamp
    # distinguish its runs, and canonical inspect rechecks the immutable labels.
    ident, labels = selected
    item = read_engine(b'/v1.47/containers/'+ident.encode()+b'/json')
    require(checked(item)==(name, selected))
    state = item['State']
    require(state['Status']=='running' and state['Running'] is True)
    require(all(state[key] is False for key in ('Dead','Restarting','Paused')))
    pid, stamp = state['Pid'], state['StartedAt']
    require(type(pid) is int and pid>0 and valid(stamp) and not stamp.startswith('0001-'))
    # Only hook preparation needs image defaults. Ordinary exec never receives them.
    if context is not None:
        config = item['Config']
        context.update(user=config['User'],env=config['Env'] or [])
    return pid, stamp

def replay_start():
    # Moby flushes headers before registering the listener. Include the
    # Engine's current second in replay, independent of caller clock skew.
    from datetime import datetime
    info = read_engine(b'/v1.47/info')
    require(info['ID']==engine['id'])
    stamp = info['SystemTime']
    require(re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)',stamp))
    whole = re.sub(r'\.\d+', '', stamp).replace('Z','+00:00')
    since = int(datetime.fromisoformat(whole).timestamp())
    require(since>0)
    return str(since).encode()

def subscribe(stack, ident, since):
    filters = quote(json.dumps({'type':['container'],'container':[ident],'event':['exec_die','exec_detach']}),safe='')
    client = stack.enter_context(connected())
    stream = stack.enter_context(client.makefile('rb'))
    client.sendall(b'GET /v1.47/events?since='+since+b'&filters='+filters.encode()+b' HTTP/1.1\r\nHost: localhost\r\n\r\n')
    response(stream,streaming='events')
    return client,stream

def start_exec(stack,exec_id):
    client = stack.enter_context(connected())
    stream = stack.enter_context(client.makefile('rb'))
    options = dict(Detach=False,Tty=request['tty'])
    if request.get('verb')=='hook':
        # Native node-pty defaults in the pinned CLI, in Engine row/column order.
        options['ConsoleSize'] = [24,80]
    body = json.dumps(options).encode()
    client.sendall(b'POST /v1.47/exec/'+exec_id.encode()+b'/start HTTP/1.1\r\n'
                   b'Host: localhost\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n'
                   b'Content-Type: application/json\r\nContent-Length: '+str(len(body)).encode()+b'\r\n\r\n'+body)
    try:
        response(stream,streaming='attach')
    except HttpError as error:
        global diagnostic
        diagnostic = error.message
        raise
    # Interrupt a blocked drain before closing its buffered reader if inspect fails.
    def interrupt():
        try:
            client.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
    stack.callback(interrupt)
    return client,stream

def inspect_exec(exec_id,ident):
    details = read_engine(b'/v1.47/exec/'+exec_id.encode()+b'/json')
    require(details['ID']==exec_id and details['ContainerID']==ident)
    require(type(details['Running']) is bool and type(details['Pid']) is int and details['Pid']>=0)
    return details

def register(stack,selected,ended):
    ident = selected[0]
    run = (request['initPid'],request['startedAt'])
    require(running(selected)==run)
    since = replay_start()
    subscription,events = subscribe(stack,ident,since)
    require(running(selected)==run)
    body = dict(Cmd=request['argv'],AttachStdout=True,AttachStderr=True,
                AttachStdin=('input' in request or request.get('verb')=='hook'),Tty=request['tty'],Env=request['env'],
                WorkingDir=request['cwd'],User=request['user'])
    if request.get('verb')=='hook':
        require(body['Tty'] and 'input' not in request)
        body['ConsoleSize'] = [24,80]
    try:
        created = read_engine(b'/v1.47/containers/'+ident.encode()+b'/exec',
                              b'POST',json.dumps(body).encode(),201)
    except HttpError as error:
        # A direct registration conflict rejects the command before ExecStart.
        if error.args==(409,):
            return dict(phase='refused',status=409)
        raise
    exec_id = created['Id']
    require(re.fullmatch('[a-f0-9]{64}',exec_id))
    # Check association before starting anything, independently of the
    # registration reply. An exec that already ran cannot be admitted again.
    registration = inspect_exec(exec_id,ident)
    process = registration['ProcessConfig']
    require(not registration['Running'] and registration['Pid']==0 and registration['ExitCode'] is None)
    require(process['entrypoint']==body['Cmd'][0] and process['arguments']==body['Cmd'][1:])
    require(process['tty'] is body['Tty'] and process['privileged'] is False)
    require(not body['User'] or process['user']==body['User'])
    require(registration['OpenStdin'] is body['AttachStdin'])
    require(registration['OpenStdout'] is True and registration['OpenStderr'] is True)
    require(running(selected)==run)
    client, attachment = start_exec(stack,exec_id)
    finish = pump(client,attachment,body['Tty'],outputs,ended)
    live = None
    def collect_exit():
        # EOF alone can mean a failed start. Never extend the node deadline
        # when bounding the remaining event and terminal-inspection wait.
        ended.wait()
        remaining = signal.getitimer(signal.ITIMER_REAL)[0]
        require(remaining>0)
        signal.setitimer(signal.ITIMER_REAL,min(remaining,5))
        finish()
        subscription.settimeout(min(4,remaining))
        observed = witness(events,ident,exec_id,subscription)
        terminal = inspect_exec(exec_id,ident)
        code = terminal['ExitCode']
        require(not terminal['Running'] and type(code) is int and 0<=code<=255)
        require(terminal['Pid']>0 and (live is None or terminal['Pid']==live))
        require(code==observed)
        if live is None:
            require(running(selected)==run)
        return dict(phase='exited',instanceId=ident,execId=exec_id,pid=terminal['Pid'],
                    initPid=run[0],startedAt=run[1],exitCode=code,**captured())

    # Positive PID evidence permits releasing the lock before exit.
    # Short commands instead prove their entire result under the lock.
    while True: # admission
        details = inspect_exec(exec_id,ident)
        pid = details['Pid']
        if pid>0 and details['Running']:
            require(details['ExitCode'] is None)
            live = pid
            require(running(selected)==run)
            return collect_exit
        if ended.is_set() or details['ExitCode'] is not None:
            return collect_exit()
        ended.wait(0.01)

def admit():
    # Reject an unaudited router before registering a guest command.
    version,_ = read_engine(b'/version')
    commit = version['GitCommit']
    if (engine['version']!='29.10.1' or version['Version']!=engine['version'] or
            not valid(commit) or len(commit)<7 or
            not '54cd494d0b39abfc7a958fcc876f706271f8b909'.startswith(commit)):
        unsupported()
    selected = inventory(name).get(name)
    with ExitStack() as stack:
        ended = Event()
        with locked(name):
            current = inventory(name).get(name)
            require(current==selected)
            proof = register(stack,selected,ended)
        return proof() if callable(proof) else proof

try:
    if action=='run':
        with locked(name):
            selected = inventory(name)[name]
            result = {}
            pid,stamp = running(selected,result if request.get('verb')=='hooks' else None)
            result.update(instanceId=selected[0],initPid=pid,startedAt=stamp)
    else:
        result = admit()
except Exception:
    result = (dict(phase='sent',**captured()) if dispatched else
              dict(phase='preflight',reason='unavailable'))
reply(result)
`;
