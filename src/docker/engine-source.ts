/**
 * Node-side Engine reads without CLI configuration, forwarding proxies or redirects.
 * The socket endpoint is trusted. HTTP/1.1 cannot attribute unsolicited responses
 * arriving between the reuse check and the next send, so those are outside the guarantee.
 */

/**
 * Bounded HTTP/1.1 Engine JSON. Only plain chunks without extensions or trailers
 * are accepted. An explicit length or chunk coding is required for bodies.
 * @see https://www.rfc-editor.org/rfc/rfc9112#section-6.3
 * @internal
 */
export const engineSource = String.raw`
import signal, sys
signal.signal(signal.SIGALRM, signal.SIG_DFL)
signal.pthread_sigmask(signal.SIG_UNBLOCK,{signal.SIGALRM})
signal.setitimer(signal.ITIMER_REAL,int(sys.argv[1])/1000)
import json, os, re, socket, stat
LIMIT = 4*1024*1024

# Version checking precedes any filesystem probes or socket activity.
python = '.'.join(map(str, sys.version_info[:3]))

diagnostic = None

class ResponseLimit(ValueError):
    """A complete response cannot fit the transport envelope."""

def reply(result):
    # The receiver checks compact UTF-8 encoding to reject duplicate keys.
    envelope = dict(protocol=1,result=result)
    if diagnostic is not None:
        envelope['providerDiagnostic'] = diagnostic
    data = json.dumps(envelope, ensure_ascii=False,
                      separators=(',', ':'), allow_nan=False).encode()
    if len(data)>LIMIT: raise ResponseLimit()
    sys.stdout.buffer.write(len(data).to_bytes(4, 'big') + data)

# Strict realpath must propagate errors instead of returning a partial path.
if sys.version_info[:2] < (3, 10):
    reply(dict(status='unsupported-python', python=python))
    sys.exit(0)

def require(condition):
    if not condition:
        raise ValueError()

# Ordinary JSON decoders silently keep the last of several identity fields.
def unique(pairs):
    data = dict(pairs)
    require(len(data) == len(pairs))
    return data

def decode(data,array=False):
    value = json.loads(data.decode('utf-8'), object_pairs_hook=unique,
                       parse_constant=lambda _: require(False))
    require(type(value) is (list if array else dict))
    return value

prefix = sys.stdin.buffer.read(4)
size = int.from_bytes(prefix,'big')
require(len(prefix)==4 and size<=LIMIT)
frame = sys.stdin.buffer.read(size+1)
require(len(frame)==size)
request = decode(frame)
require(request['protocol']==1 and request['operation'] in ('inspect','scope'))

class HttpError(Exception):
    """Status drives classification. Only the JSON message may accompany it."""
    message = None

def response(stream, array=False, expected=200, reuse=False, streaming=None, archive=False, builder=False, progress=False):
    closing = False
    remaining = LIMIT
    if archive:
        remaining *= 16
    def line():
        nonlocal remaining
        if not remaining: raise ResponseLimit()
        data = stream.readline(min(remaining,65536))
        if len(data)==remaining and not data.endswith(b'\r\n'): raise ResponseLimit()
        remaining -= len(data)
        require(data.endswith(b'\r\n'))
        return data[:-2]
    def take(count):
        nonlocal remaining
        if count>remaining: raise ResponseLimit()
        remaining -= count
        data = stream.read(count)
        require(len(data)==count)
        return data
    while True:
        start = remaining
        status = line()
        require(re.fullmatch(rb'HTTP/1\.1 [1-5][0-9]{2} [\t\x20-\x7e\x80-\xff]*',status))
        code = int(status[9:12])
        headers = {}
        while True:
            field = line()
            require(start-remaining<=65536)
            if not field:
                break
            key,colon,value = field.partition(b':')
            require(colon and re.fullmatch(rb"[!#$%&'*+.^_\x60|~a-zA-Z0-9-]+",key))
            require(re.fullmatch(rb'[\t\x20-\x7e\x80-\xff]*',value))
            key = key.lower()
            if (builder and key==b'builder-version') or key in (b'content-length',b'transfer-encoding',b'content-type',b'connection',b'upgrade'):
                require(key not in headers)
                headers[key] = value.strip(b' \t').lower()
        closing |= any(token.strip()==b'close' for token in headers.get(b'connection',b'').split(b','))
        length = headers.get(b'content-length')
        coding = headers.get(b'transfer-encoding')
        if code==101 and streaming=='attach':
            media = b'raw-stream' if request['tty'] else b'multiplexed-stream'
            require(headers.get(b'content-type')==b'application/vnd.docker.'+media)
            require(headers.get(b'upgrade')==b'tcp' and headers.get(b'connection')==b'upgrade')
            require(length is None and coding is None)
            return
        if code>=200:
            break
        require(code!=101 and length is None and coding is None)
    # Events are a live JSON stream: admission needs the successful headers,
    # then consumes replay and the live tail without waiting for stream closure.
    # A refused upgrade is a framed HTTP error. Only 101 can start attachment.
    if streaming=='attach':
        require(code>=400)
    elif streaming is not None:
        require(streaming=='events' and code==200 and not closing)
        require(coding==b'chunked' and length is None)
        require(headers.get(b'content-type',b'').split(b';')[0]==b'application/json')
        return
    # RFC 9112 section 6.3: a 304 length describes the selected representation.
    if code==304:
        raise HttpError(code)
    if code==204:
        require(length is None and coding is None)
        if expected==204:
            return
        raise HttpError(code)
    if coding is None:
        require(length and length.isdigit() and len(length)<=16)
        body = take(int(length))
    else:
        require(length is None and coding==b'chunked')
        body = bytearray()
        while True:
            token = line()
            require(re.fullmatch(rb'[0-9a-fA-F]{1,16}',token))
            count = int(token,16)
            body.extend(take(count))
            require(take(2)==b'\r\n')
            if not count:
                break
    if code!=expected:
        error = HttpError(code)
        if code>=400 and headers.get(b'content-type',b'').split(b';')[0]==b'application/json':
            try:
                message = decode(body).get('message')
                if type(message) is str:
                    message.encode('utf-8')
                    error.message = message
            except (ValueError,RecursionError):
                pass
        raise error
    if builder:
        require(headers.get(b'builder-version')==b'2' and body==b'OK')
        return
    if progress:
        require(headers.get(b'content-type',b'').split(b';')[0]==b'application/json')
        return body
    if archive:
        return body
    require(headers.get(b'content-type',b'').split(b';')[0]==b'application/json')
    if reuse:
        return decode(body), closing
    return decode(body,array)

def connected():
    client = socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
    try:
        client.connect(request['socket'])
        if request['operation']=='scope':
            verify_peer(client)
        return client
    except BaseException:
        client.close()
        raise

def exchange(client,stream,path,method=b'GET',payload=b'',expected=200):
    headers = b''
    global dispatched
    if method!=b'GET':
        dispatched = True
        headers = b'Content-Type: application/json\r\nContent-Length: '+str(len(payload)).encode()+b'\r\n'
    client.sendall(method+b' '+path+b' HTTP/1.1\r\nHost: localhost\r\n'+headers+b'\r\n'+payload)
    if path==b'/version':
        return response(stream,reuse=True)
    try:
        if method==b'GET' and path.endswith((b'/get',b'/export')):
            return response(stream,archive=True)
        return response(stream,path.startswith(b'/v1.47/containers/json?'),expected)
    except HttpError as error:
        global diagnostic
        if method!=b'GET':
            diagnostic = error.message
        raise

def read_engine(path,method=b'GET',payload=b'',expected=200):
    with connected() as client, client.makefile('rb') as stream:
        return exchange(client,stream,path,method,payload,expected)

def valid(value):
    return type(value) is str and value.strip() and len(value)<=4096 and not re.search(r'[\x00-\x1f\x7f-\x9f\ud800-\udfff]',value)

def api(value):
    require(valid(value) and re.fullmatch(r'[0-9]{1,12}\.[0-9]{1,12}', value))
    return tuple(map(int, value.split('.')))

def inspect_engine():
    # Do not expose unselected /info fields such as registry and proxy settings.
    stage = 'version'
    try:
        with connected() as client, client.makefile('rb') as stream:
            version, closing = exchange(client,stream,b'/version')
            require(valid(version['Version']))
            minimum, maximum = version['MinAPIVersion'], version['ApiVersion']
            require(api(minimum) <= api(maximum))
            if not api(minimum) <= (1, 47) <= api(maximum):
                return dict(status='unavailable', stage=stage, reason='unsupported-api',
                            minimumApi=minimum, maximumApi=maximum)
            # Only compatible versions need a second exchange.
            require(not closing)
            # No pipelining: preexisting bytes cannot answer the next request.
            # BufferedReader.peek also probes the socket, so never let it wait.
            client.setblocking(False)
            try:
                require(not stream.peek(1))
                try:
                    client.recv(1,socket.MSG_PEEK)
                except BlockingIOError:
                    pass
                else:
                    # Either a queued byte or EOF prevents reuse.
                    raise ValueError()
            finally:
                client.setblocking(True)
            stage = 'info'
            info = exchange(client,stream,b'/v1.47/info')
        if request['operation']=='scope':
            verify_root(info)
        require(info['ServerVersion'] == version['Version'])
        for key in ('ID', 'OSType', 'Architecture'):
            require(valid(info[key]))
        for key in ('CPUShares', 'MemoryLimit', 'SwapLimit'):
            require(info.get(key) is None or type(info[key]) is bool)
        commit = info.get('RuncCommit')
        require(commit is None or type(commit) is dict)
        for key in ('CgroupVersion','CgroupDriver','DefaultRuntime'):
            require(info.get(key) is None or valid(info[key]))
        require(not commit or commit.get('ID') is None or valid(commit['ID']))
        security = info.get('SecurityOptions')
        require(security is None or (type(security) is list and len(security)<=256 and all(map(valid,security))))
        require(len(json.dumps(security,ensure_ascii=False).encode())<=LIMIT//2)
        return dict(status='observed', id=info['ID'], version=version['Version'],
                    minimumApi=minimum, maximumApi=maximum, os=info['OSType'],
                    architecture=info['Architecture'], cgroupVersion=info.get('CgroupVersion'),
                    **(dict(dataRoot=info.get("DockerRootDir")) if request["operation"]=="scope" else {}),
                    cgroupDriver=info.get('CgroupDriver'), runtime=info.get('DefaultRuntime'),
                    runcCommit=commit.get('ID') if commit else None,
                    securityOptions=info.get('SecurityOptions'), cpuShares=info.get('CPUShares'),
                    memoryLimit=info.get('MemoryLimit'), swapLimit=info.get('SwapLimit'))
    except HttpError as error:
        return dict(status='unavailable', stage=stage, reason='http', httpStatus=error.args[0])
    except OSError:
        return dict(status='unavailable', stage=stage, reason='socket')
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        return dict(status='unavailable', stage=stage, reason='invalid-response')
`;
