/** Attached Engine admission within the same lock domain as lifecycle transitions. */
import { scopePrelude } from './scope-source.js';

/**
 * The event subscription and attachment outlive the admission lock. A short
 * command without a witnessed live PID cannot produce an admission receipt.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 * @internal
 */
export const admissionSource =
  scopePrelude +
  String.raw`
from contextlib import ExitStack
from threading import Thread, Event
require(action=='admission')
name = request['name']

def running(selected):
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
    return pid, stamp

def subscribe(stack, ident):
    filters = quote(json.dumps({'type':['container'],'container':[ident],'event':['exec_die']}),safe='')
    client = stack.enter_context(connected())
    stream = stack.enter_context(client.makefile('rb'))
    client.sendall(b'GET /v1.47/events?filters='+filters.encode()+b' HTTP/1.1\r\nHost: localhost\r\n\r\n')
    response(stream,streaming='events')
    return stream

def start_exec(stack,exec_id):
    client = stack.enter_context(connected())
    stream = stack.enter_context(client.makefile('rb'))
    body = b'{"Detach":false,"Tty":false}'
    client.sendall(b'POST /v1.47/exec/'+exec_id.encode()+b'/start HTTP/1.1\r\n'
                   b'Host: localhost\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n'
                   b'Content-Type: application/json\r\nContent-Length: '+str(len(body)).encode()+b'\r\n\r\n'+body)
    response(stream,streaming='attach')
    # Interrupt a blocked drain before closing its buffered reader if inspect fails.
    def interrupt():
        try:
            client.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
    stack.callback(interrupt)
    return stream

def drain(stream,ended):
    # Discard bytes in bounded chunks. Guest data can neither supply an
    # admission receipt nor stall an inspect by filling the attach socket.
    try:
        while stream.read1(65536):
            pass
    except OSError:
        pass
    finally:
        ended.set()

def register(stack,selected,ended):
    ident = selected[0]
    run = running(selected)
    subscribe(stack,ident)
    require(running(selected)==run)
    body = dict(Cmd=request['argv'],AttachStdout=True,AttachStderr=True,AttachStdin=False,Tty=False)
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
    registration = read_engine(b'/v1.47/exec/'+exec_id.encode()+b'/json')
    require(registration['ID']==exec_id and registration['ContainerID']==ident)
    require(registration['Running'] is False and registration['Pid']==0)
    require(running(selected)==run)
    attachment = start_exec(stack,exec_id)
    Thread(target=drain,args=(attachment,ended),daemon=True).start()
    # Hijacking precedes process creation. Poll only the specific exec and
    # never replay either write, even after a lost registration or upgrade.
    while not ended.is_set():
        details = read_engine(b'/v1.47/exec/'+exec_id.encode()+b'/json')
        require(details['ID']==exec_id and details['ContainerID']==ident)
        pid = details['Pid']
        require(type(pid) is int and pid>=0 and type(details['Running']) is bool)
        if pid>0 and details['Running']:
            require(running(selected)==run)
            return dict(phase='admitted',instanceId=ident,execId=exec_id,
                        pid=pid,initPid=run[0],startedAt=run[1])
        ended.wait(0.01)
    raise ValueError()

def admit():
    # Fail before creating any lock for an absent, stale or foreign publication.
    selected = inventory(name).get(name)
    actual = selected[0] if selected else None
    if actual!=request['expected']:
        return dict(phase='preflight',replaced=actual)
    with ExitStack() as stack:
        ended = Event()
        with locked(name):
            require(inventory(name).get(name)==selected)
            proof = register(stack,selected,ended)
        if proof['phase']=='admitted':
            ended.wait()
        return proof

try:
    result = admit()
except Exception:
    result = dict(phase='sent' if dispatched else 'preflight',reason='unavailable')
reply(result)
`;
