/**
 * Guest-side completion protocol. Only the supervisor owns the attachment.
 * @see https://docs.python.org/3/library/selectors.html
 * @see https://docs.python.org/3/library/subprocess.html
 */
/** Trusted isolated Python program run in the guest as the selected user. @internal */
export const supervisorSource = String.raw`
import os, sys, subprocess, selectors, struct, hashlib, time, errno, tty

terminal = sys.argv[1]=='tty'
budget = int(sys.argv[2])/1000
streams = selectors.DefaultSelector()
if terminal:
    # Keep the outer terminal transparent to binary records. Only the inner
    # terminal performs the guest's normal line transformations.
    tty.setraw(1)
    master,slave = os.openpty()
    child = subprocess.Popen(sys.argv[3:],stdin=slave,stdout=slave,stderr=slave)
    os.close(slave)
    streams.register(master,selectors.EVENT_READ,1)
else:
    child = subprocess.Popen(sys.argv[3:],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    streams.register(child.stdout,selectors.EVENT_READ,1)
    streams.register(child.stderr,selectors.EVENT_READ,2)

# A child may leave writers behind. An expired drain never gets a trailer.
digest = hashlib.sha256()
sizes = [0,0]
deadline = None
while streams.get_map():
    if deadline is None and child.poll() is not None:
        deadline = time.monotonic()+budget
    if deadline is not None and time.monotonic()>=deadline:
        sys.exit(125)
    for key,_ in streams.select(0.02):
        try:
            data = os.read(key.fd,65536)
        except OSError as error:
            # Linux PTY masters report EIO when the last slave closes.
            if not terminal or error.errno!=errno.EIO:
                raise
            data = b''
        if not data:
            streams.unregister(key.fd)
            continue
        sizes[key.data-1] += len(data)
        record = struct.pack('>BI',key.data,len(data))+data
        digest.update(record)
        sys.stdout.buffer.write(record)
        sys.stdout.buffer.flush()

code = child.wait()
if code<0:
    sys.exit(125)
sys.stdout.buffer.write(struct.pack('>BIII',0,code,*sizes)+digest.digest())
sys.stdout.buffer.flush()
sys.exit(code)
`;

/** Verify the exact ordered transcript before trusting the supervisor exit. @internal */
export const decoderSource = String.raw`
import struct, hashlib

def decode_guest(data,outputs,tty):
    offset = 0
    digest = hashlib.sha256()
    while offset<len(data):
        tag = data[offset]
        if tag==0:
            require(len(data)-offset==45)
            code,out,err = struct.unpack_from('>III',data,offset+1)
            require(code<=255 and (out,err)==tuple(map(len,outputs)))
            require(data[offset+13:]==digest.digest())
            return code
        require(tag in (1,2) and (not tty or tag==1))
        start = offset+5
        size = int.from_bytes(data[offset+1:start],'big')
        require(0<size<=65536 and start+size<=len(data))
        outputs[tag-1].extend(data[start:start+size])
        digest.update(data[offset:start+size])
        offset = start+size
    raise ValueError()
`;
