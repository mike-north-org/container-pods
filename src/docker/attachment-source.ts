/**
 * Bound the byte streams independently of the Engine's process observations.
 * @see https://github.com/moby/moby/blob/docker-v29.10.1/daemon/exec.go
 * @see https://github.com/moby/moby/blob/docker-v29.10.1/daemon/server/router/container/exec.go
 * @see https://github.com/moby/moby/blob/docker-v29.10.1/daemon/monitor.go
 */
import { decoderSource } from './supervisor-source.js';
/** Python attachment and event decoders shared by fast and live exits. @internal */
export const attachmentSource =
  decoderSource +
  String.raw`
import base64
from threading import Thread, Event

def drain(stream,tty,outputs,encoded=False):
    # Leave room for base64, identities and the receipt in the control frame.
    remaining = 3*(LIMIT//4)-4096
    while True:
        if tty:
            data = stream.read1(65536)
            if not data:
                break
            channel = 0
        else:
            header = stream.read(8)
            if not header:
                break
            require(len(header)==8 and header[0] in (1,2) and header[1:4]==bytes(3))
            channel = header[0]-1
            size = int.from_bytes(header[4:],'big')
            require(size<=remaining)
            data = stream.read(size)
            require(len(data)==size)
        remaining -= len(data)
        require(remaining>=0)
        outputs[channel].extend(data)
    if not encoded:
        check_diagnostic(outputs)

def check_diagnostic(outputs):
    # The pinned router uses a background context. After successful task
    # creation the only non-detach error is wrapped with this diagnostic.
    # Even a guest imitation or a truncated prefix makes attribution unsafe.
    diagnostic = b'exec attach failed'
    for data in outputs:
        require(diagnostic not in data and
                not any(data.endswith(diagnostic[:i]) for i in range(1,len(diagnostic))))

def witness(stream,ident,exec_id,client=None):
    # Chunk boundaries and event boundaries are independent. A stream can
    # include exits from previously admitted commands in this same container.
    pending = bytearray()
    found = None
    while True:
        line = stream.readline(19)
        require(re.fullmatch(rb'[0-9a-fA-F]{1,16}\r\n',line))
        size = int(line,16)
        require(0<size<=LIMIT-len(pending))
        chunk = stream.read(size)
        require(len(chunk)==size and stream.read(2)==b'\r\n')
        pending.extend(chunk)
        while b'\n' in pending:
            record,_,pending = pending.partition(b'\n')
            event = decode(record)
            actor = event['Actor']
            require(event['Type']=='container' and actor['ID']==ident)
            attrs = actor['Attributes']
            if attrs['execID']!=exec_id:
                continue
            require(found is None and event['Action']=='exec_die')
            code = attrs['exitCode']
            require(re.fullmatch(r'0|[1-9][0-9]{0,2}',code) and int(code)<=255)
            found = int(code)
        if found is not None:
            # Reject duplicate evidence already queued without waiting for
            # another event on a subscription that normally stays open.
            if client is not None:
                client.setblocking(False)
            if stream.peek(1):
                continue
            require(not pending)
            return found

def pump(client,stream,tty,outputs,ended):
    # The sender runs independently so neither a full pipe nor backpressure
    # can prevent the lock owner from observing a live process.
    sent = Event()
    def feed():
        try:
            if 'input' in request:
                client.sendall(base64.b64decode(request['input'],validate=True))
                client.shutdown(socket.SHUT_WR)
            sent.set()
        except OSError:
            client.shutdown(socket.SHUT_RDWR)
    clean = Event()
    wire = [bytearray(),bytearray()]
    def receive():
        try:
            drain(stream,tty,wire,True)
            clean.set()
        except (OSError,ValueError):
            pass
        finally:
            ended.set()
    Thread(target=receive,daemon=True).start()
    sender = Thread(target=feed,daemon=True)
    sender.start()
    def finish():
        # A decoded prefix stays untrusted on every failure, including an
        # incomplete trailer or a router write after the supervisor exited.
        code = decode_guest(wire[0],outputs,tty)
        require(clean.is_set() and not wire[1])
        check_diagnostic(outputs)
        sender.join()
        require(sent.is_set())
        return code
    return finish

def captured():
    return dict(stdout=base64.b64encode(outputs[0]).decode(),
                stderr=base64.b64encode(outputs[1]).decode())
`;
