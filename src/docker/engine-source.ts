/** Node-side Engine reads. No CLI configuration, forwarding proxy or redirect handling. */

/**
 * A private control channel with one bounded HTTP/1.1 response per Unix connection.
 * Both length and chunk framing must account for the complete message. Reading to
 * close also detects a second response smuggled behind an otherwise valid body.
 * @see https://www.rfc-editor.org/rfc/rfc9112#section-6.3
 * @internal
 */
export const engineSource = String.raw`
import json, os, re, signal, socket, stat, sys

# Version checking precedes any filesystem probes or socket activity.
python = '.'.join(map(str, sys.version_info[:3]))

def reply(result):
    # The receiver checks compact UTF-8 encoding to reject duplicate keys.
    data = json.dumps(dict(protocol=1, result=result), ensure_ascii=False,
                      separators=(',', ':'), allow_nan=False).encode()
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

def decode(data):
    value = json.loads(data.decode('utf-8'), object_pairs_hook=unique,
                       parse_constant=lambda _: require(False))
    require(type(value) is dict)
    return value

frame = sys.stdin.buffer.read()
require(len(frame) >= 4 and int.from_bytes(frame[:4], 'big') == len(frame) - 4)
request = decode(frame[4:])
require(request['protocol'] == 1 and request['operation'] == 'inspect')
# An executor can lose its cancellation channel. The helper also bounds itself.
signal.signal(signal.SIGALRM, signal.SIG_DFL)
signal.setitimer(signal.ITIMER_REAL, request['timeoutMs'] / 1000)

# Bound wire bytes, including chunk overhead, even when no length was supplied.
MAX_REPLY = 4 * 1024 * 1024

def unchunk(data):
    # Engine JSON responses have neither chunk extensions nor trailers.
    body = bytearray()
    offset = 0
    while True:
        end = data.find(b'\r\n', offset)
        require(end >= 0 and re.fullmatch(rb'[0-9a-fA-F]{1,16}', data[offset:end]))
        size = int(data[offset:end], 16)
        start = end + 2
        offset = start + size + 2
        require(data[offset-2:offset] == b'\r\n')
        if not size:
            require(offset == len(data))
            return body
        body.extend(data[start:offset-2])

class HttpError(Exception):
    """Only a numeric status can cross the control channel on rejection."""

def response(data):
    head, separator, body = data.partition(b'\r\n\r\n')
    require(separator and len(head) <= 65536)
    status, *lines = head.split(b'\r\n')
    require(re.fullmatch(rb'HTTP/1\.1 [1-5][0-9]{2} [^\r\n]*', status))
    code = int(status[9:12])
    if code != 200:
        raise HttpError(code)
    headers = {}
    for line in lines:
        key, colon, value = line.partition(b':')
        require(colon and re.fullmatch(rb'[A-Za-z0-9_-]+', key))
        key = key.lower()
        if key in (b'content-length', b'transfer-encoding', b'content-type'):
            require(key not in headers)
            headers[key] = value.strip(b' \t').lower()
    require(headers.get(b'content-type', b'').split(b';')[0] == b'application/json')
    size = headers.get(b'content-length')
    coding = headers.get(b'transfer-encoding')
    if coding is not None:
        require(size is None and coding == b'chunked')
        body = unchunk(body)
    else:
        require(size and size.isdigit() and int(size) == len(body))
    return decode(body)

def read_engine(path):
    # The only request targets are library constants. The socket is never a URL.
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.connect(request['socket'])
        client.sendall(b'GET ' + path + b' HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
        wire = bytearray()
        while True:
            chunk = client.recv(65536)
            if not chunk:
                return response(bytes(wire))
            wire.extend(chunk)
            require(len(wire) <= MAX_REPLY)

def api(value):
    require(re.fullmatch(r'[0-9]+\.[0-9]+', value))
    return tuple(map(int, value.split('.')))

def inspect_engine():
    # Do not expose unselected /info fields such as registry and proxy settings.
    stage = 'version'
    try:
        version = read_engine(b'/version')
        require(type(version['Version']) is str and version['Version'].strip())
        minimum, maximum = version['MinAPIVersion'], version['ApiVersion']
        require(api(minimum) <= api(maximum))
        if not api(minimum) <= (1, 47) <= api(maximum):
            return dict(status='unavailable', stage=stage, reason='unsupported-api',
                        minimumApi=minimum, maximumApi=maximum)
        stage = 'info'
        info = read_engine(b'/v1.47/info')
        require(info['ServerVersion'] == version['Version'])
        for key in ('ID', 'OSType', 'Architecture'):
            require(type(info[key]) is str and info[key].strip())
        for key in ('CPUShares', 'MemoryLimit', 'SwapLimit'):
            require(info.get(key) is None or type(info[key]) is bool)
        commit = info.get('RuncCommit')
        require(commit is None or type(commit) is dict)
        return dict(status='observed', id=info['ID'], version=version['Version'],
                    minimumApi=minimum, maximumApi=maximum, os=info['OSType'],
                    architecture=info['Architecture'], cgroupVersion=info.get('CgroupVersion'),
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
