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

# A digest in a FROM instruction can still cause registry resolution. Only
# scratch stages reach the frontend. Rehydrate a bounded, plain local layer
# whose entire usable filesystem and inherited configuration are provable.
def image_platform(image):
    # Match the pinned frontend's containerd/platforms Normalize on Linux.
    # A default variant can disappear from the exported configuration.
    require(image['Os'].lower()=='linux')
    arch=image['Architecture'].lower()
    variant=image.get('Variant','').lower()
    if arch=='i386': arch,variant='386',''
    elif arch in ('x86_64','x86-64','amd64'):
        arch='amd64'
        if variant=='v1': variant=''
    elif arch in ('aarch64','arm64'):
        arch='arm64'
        if variant in ('8','v8','v8.0'): variant=''
        elif variant in ('9','9.0','v9.0'): variant='v9'
    elif arch=='armhf': arch,variant='arm','v7'
    elif arch=='armel': arch,variant='arm','v6'
    elif arch=='arm':
        if variant in ('','7'): variant='v7'
        elif variant in ('5','6','8'): variant='v'+variant
    require(re.fullmatch('[a-z0-9_]+',arch))
    require(not variant or re.fullmatch('[a-z0-9_]+(?:[.][0-9]+)*',variant))
    return 'linux/'+arch+('/'+variant if variant else '')

def local_image(ident):
    import gzip
    path=b'/v1.47/images/'+ident.encode()
    image=read_engine(path+b'/json')
    require(image['Id']==ident)
    platform=image_platform(image)
    config=image['Config']
    require(type(config) is dict)
    for field in ('OnBuild','Volumes','Labels','Cmd','Entrypoint','Shell','User','Healthcheck','ExposedPorts','StopSignal'):
        require(not config.get(field))
    require(config.get('WorkingDir','') in ('','/'))
    require(not config.get('Env') or config['Env']==['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'])
    diff,=image['RootFS']['Layers']
    data=read_engine(path+b'/get')
    with tarfile.open(fileobj=io.BytesIO(data),mode='r:') as archive:
        entries={}
        for entry in archive:
            require(len(entries)<16384 and entry.name not in entries and not entry.issparse())
            entries[entry.name]=entry
        def content(key):
            entry=entries[key]
            require(entry.type in (tarfile.REGTYPE,tarfile.AREGTYPE))
            return archive.extractfile(entry).read()
        manifest,=decode(content('manifest.json'),True)
        layer,=manifest['Layers']
        blob=content(layer)
    if blob.startswith(b'\x1f\x8b'):
        with gzip.GzipFile(fileobj=io.BytesIO(blob)) as stream:
            blob=stream.read(64*1024**2+1)
    require(len(blob)<=64*1024**2 and 'sha256:'+hashlib.sha256(blob).hexdigest()==diff)
    with tarfile.open(fileobj=io.BytesIO(blob),mode='r:') as archive:
        seen=set()
        for member in archive:
            name=member.name
            require(len(seen)<16384 and name not in seen and re.fullmatch('[a-zA-Z0-9_.+/-]+',name))
            require(all(p not in ('','.','..') and not p.startswith('.wh.') for p in name.split('/')))
            require(member.type in (tarfile.REGTYPE,tarfile.AREGTYPE,tarfile.DIRTYPE))
            require(not member.issparse() and not member.mode & 0o7000)
            require(set(member.pax_headers)<=set(('mtime','atime','ctime')))
            seen.add(name)
        require(seen)
    return blob,platform

def offline(recipe,files,arch):
    # Emit a closed grammar instead of passing through unparsed Dockerfile
    # syntax. No directives, continuation, substitution, implicit frontend,
    # RUN flags, inherited triggers or user-controlled ADD are possible.
    sources={}
    stages=[]
    def dependency(ref):
        require(re.fullmatch('sha256:[0-9a-f]{64}',ref))
        if ref not in sources:
            require(len(sources)<8)
            name='.cp-layer-'+ref[7:]+'.tar'
            files[name],platform=local_image(ref)
            require(sum(map(len,files.values()))<=64*1024**2)
            sources[ref]=(name,platform)
        return sources[ref]
    main=[]
    for raw in recipe.decode('ascii').split('\n'):
        line=raw.strip(' \t\r')
        if not line: continue
        require(re.fullmatch('[ -~]+',line) and not any(c in line for c in ('\\', '$','<','#')))
        op,_,args=line.partition(' ')
        op=op.upper()
        args=args.strip()
        if not main:
            require(op=='FROM')
            main.append('FROM scratch')
            target=image_platform(dict(Os='linux',Architecture=arch))
            if args!='scratch':
                name,platform=dependency(args)
                require(platform.split('/')[:2]==target.split('/')[:2])
                target=platform
                main.append('ADD '+name+' /')
        elif op=='COPY':
            fields=args.split()
            flag=''
            if fields and fields[0].startswith('--from='):
                name,_=dependency(fields.pop(0)[7:])
                if name not in stages: stages.append(name)
                flag='--from='+str(stages.index(name))+' '
            require(len(fields)==2)
            for value in fields:
                require(re.fullmatch('[a-zA-Z0-9_.+/-]+',value) and not value.startswith('-'))
                require('..' not in value.split('/'))
            if not flag:
                src=os.path.normpath('/'+fields[0].lstrip('/'))
                require(src!='/' and not src.startswith('/.cp-layer-'))
            main.append('COPY '+flag+' '.join(fields))
        elif op=='RUN':
            require(re.match('[a-zA-Z0-9_/]',args))
            main.append('RUN '+args)
        elif op=='LABEL':
            require(re.fullmatch('[a-zA-Z0-9_.-]+=[a-zA-Z0-9_.-]+',args))
            key=args.split('=')[0]
            require(key!='devcontainer.metadata' and not key.startswith('org.container-pods.'))
            main.append('LABEL '+args)
        else:
            raise ValueError()
    require(main)
    # Keep approval sensitive to the exact original bytes as well as the
    # generated recipe and every verified local dependency.
    lines=['# source '+hashlib.sha256(recipe).hexdigest()+' target '+target]
    for name in stages: lines.extend(['FROM scratch','ADD '+name+' /'])
    return ('\n'.join(lines+main)+'\n').encode(),target

def snapshot(spec,arch):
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
                require(not name.startswith('.cp-layer-'))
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
                                stream.seek(0)
                            archive.addfile(item,stream)
                finally:
                    os.close(fd)
        with tarfile.open(fileobj=sink,mode='w',format=tarfile.USTAR_FORMAT) as archive:
            visit(root,'')
            require(recipe is not None)
            files={}
            # Preserve the source file for COPY. This prefix is reserved on input.
            files['.cp-layer-recipe'],target=offline(recipe,files,arch)
            for name,content in files.items():
                item=tarfile.TarInfo(name)
                item.size=len(content)
                archive.addfile(item,io.BytesIO(content))
        return sink.getvalue(),target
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
    version,_=read_engine(b'/version')
    commit=version['GitCommit']
    require(engine['version']==version['Version']=='29.10.1' and valid(commit) and len(commit)>=7)
    require('54cd494d0b39abfc7a958fcc876f706271f8b909'.startswith(commit))
    archive,target=snapshot(spec,version['Arch'])
    digest='sha256:'+hashlib.sha256(archive).hexdigest()
    with connected() as client,client.makefile('rb') as stream:
        client.sendall(b'GET /_ping HTTP/1.1\r\nHost: localhost\r\n\r\n')
        response(stream,builder=True)
    if action=='build-preview':
        return dict(daemonId=engine['id'],version=engine['version'],digest=digest)
    require(spec['digest']==digest and spec['version']==engine['version'])
    path=b'/v1.47/build?version=2&networkmode=none&nocache=1&dockerfile=.cp-layer-recipe&platform='+quote(target,safe='').encode()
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
    require(image['Id']==ident and image_platform(image)==target)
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
