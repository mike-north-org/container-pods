/** The node owns both context passes. No archive or build log crosses Exec. */
import { scopePrelude } from './scope-source.js';

/** Deterministic archive and complete BuildKit JSON stream validation. @internal */
export const buildFunctions = String.raw`
import hashlib, io, tarfile, os, stat, re, base64

def upload(client,stream,archive):
    # BuildKit can report progress before reading the tar. Never wait for
    # socket write space without draining the response in parallel.
    from threading import Thread, Event
    sent=Event()
    def send():
        try:
            client.sendall(archive)
            sent.set()
        except OSError:
            pass
    writer=Thread(target=send,daemon=True)
    writer.start()
    body=response(stream,progress=True)
    writer.join()
    require(sent.is_set())
    return body

def proof(body):
    # The solve and status goroutines can interleave. A later trace is legal,
    # but neither a second result nor an error after the ID proves success.
    require(body.endswith(b'\n'))
    digest = None
    for line in body[:-1].split(b'\n'):
        item=decode(line)
        if 'error' in item or 'errorDetail' in item:
            return None
        if item.get('id')=='moby.image.id':
            require(digest is None and type(item.get('aux')) is dict)
            digest=item['aux'].get('ID')
            require(type(digest) is str and re.fullmatch('sha256:[0-9a-f]{64}',digest))
        elif item.get('id')=='moby.buildkit.trace':
            base64.b64decode(item['aux'],validate=True)
        else:
            require('aux' not in item and type(item.get('stream')) is str)
    require(digest is not None)
    return digest

def mount_number(fd):
    with open('/proc/self/fdinfo/%d'%fd,'rb') as info:
        number,=[row.split()[1] for row in info if row.startswith(b'mnt_id:')]
    return int(number)

def snapshot(spec):
    # Descriptor-relative traversal, including every ancestor of the grant.
    # O_PATH permits classifying special files without opening them for I/O.
    root=os.open('/',os.O_PATH|os.O_DIRECTORY)
    try:
        components=spec['root'][1:].split('/')
        for index,part in enumerate(components):
            require(part not in ('','.','..'))
            child=os.open(part,os.O_PATH|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=root)
            if index==len(components)-1:
                require(mount_number(child)==mount_number(root))
            os.close(root)
            root=child
        sink=io.BytesIO()
        members=total=0
        recipe=None
        def visit(parent,prefix):
            nonlocal members,total,recipe
            folder=os.open('.',os.O_RDONLY|os.O_DIRECTORY,dir_fd=parent)
            try:
                names=[]
                with os.scandir(folder) as entries:
                    for entry in entries:
                        members+=1
                        require(members<=spec['maxMembers'])
                        names.append(entry.name)
            finally:
                os.close(folder)
            for name in sorted(names):
                path=prefix+name
                require(len(path)<=99 and re.fullmatch('[a-zA-Z0-9_.+-]+',name))
                require(not name.lower().endswith('.dockerignore'))
                fd=os.open(name,os.O_PATH|os.O_NOFOLLOW,dir_fd=parent)
                try:
                    require(mount_number(fd)==mount_number(parent))
                    info=os.fstat(fd)
                    item=tarfile.TarInfo(path)
                    item.mode=info.st_mode & 0o777
                    item.mtime=info.st_mtime_ns//1000000000
                    if stat.S_ISDIR(info.st_mode):
                        item.type=tarfile.DIRTYPE
                        archive.addfile(item)
                        visit(fd,path+'/')
                    else:
                        require(stat.S_ISREG(info.st_mode) and info.st_nlink==1)
                        total+=info.st_size
                        require(total<=spec['maxBytes'])
                        # Reopen only the verified descriptor, never its pathname.
                        with open('/proc/self/fd/%d'%fd,'rb') as stream:
                            item.size=info.st_size
                            if path==spec['dockerfile']:
                                recipe=stream.read(item.size)
                                require(len(recipe)==item.size)
                                stream=io.BytesIO(recipe)
                            archive.addfile(item,stream)
                finally:
                    os.close(fd)
        with tarfile.open(fileobj=sink,mode='w',format=tarfile.USTAR_FORMAT) as archive:
            visit(root,'')
        require(recipe is not None)
        # Reject explicit reserved metadata early. Inheritance and expansion
        # are only knowable on the exported image, before publication.
        require(not any(key in recipe for key in (b'devcontainer.metadata',b'org.container-pods.')))
        return sink.getvalue()
    finally:
        os.close(root)
`;

/** Only an approved archive on the same verified Engine may reach /build. @internal */
export const buildSource =
  scopePrelude +
  buildFunctions +
  String.raw`
def build():
    global dispatched, diagnostic
    spec=request['build']
    require(action in ('build-preview','build'))
    archive=snapshot(spec)
    digest='sha256:'+hashlib.sha256(archive).hexdigest()
    with connected() as client,client.makefile('rb') as stream:
        client.sendall(b'GET /_ping HTTP/1.1\r\nHost: localhost\r\n\r\n')
        response(stream,builder=True)
    if action=='build-preview':
        return dict(daemonId=engine['id'],version=engine['version'],digest=digest)
    require(spec['digest']==digest and spec['version']==engine['version'])
    path=b'/v1.47/build?version=2&dockerfile='+quote(spec['dockerfile'],safe='').encode()
    with connected() as client,client.makefile('rb') as stream:
        dispatched=True
        client.sendall(b'POST '+path+b' HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/x-tar\r\nContent-Length: '+str(len(archive)).encode()+b'\r\n\r\n')
        try:
            body=upload(client,stream,archive)
        except HttpError as error:
            diagnostic=error.message
            return 'failed'
    ident=proof(body)
    if ident is None:
        return 'failed'
    image=read_engine(b'/v1.47/images/'+ident.encode()+b'/json')
    require(image['Id']==ident)
    config=image['Config']
    labels=strings(config.get('Labels') or {})
    if config.get('Volumes') or 'devcontainer.metadata' in labels or any(k.startswith(label) for k in labels):
        return 'failed'
    return dict(image=ident,digest=digest)

try:
    result=build()
except Exception:
    result='uncertain' if dispatched else 'unsupported'
reply(result)
`;
