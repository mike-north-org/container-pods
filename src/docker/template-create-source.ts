/** Node-side template configuration shares the lifecycle lock and pinned daemon. */

/** Prepare and verify immutable creation inputs without executing any authored hooks. @internal */
export const templateCreateSource = String.raw`
# Inspect only bounded in-memory tar metadata. Never extract an archive or
# resolve links. Missing entries cannot prove that a destination is safe.
import io, tarfile, gzip

def directories(targets):
    wanted=set()
    for target in targets:
        require(target.startswith('/') and not target.startswith('//') and os.path.normpath(target)==target and target!='/')
        for other in targets:
            require(not other.startswith(target+'/'))
        while target!='/':
            wanted.add(target)
            target=os.path.dirname(target)
    require(len(set(targets))==len(targets))
    return wanted

def members(data):
    with tarfile.open(fileobj=io.BytesIO(data),mode='r:') as archive:
        for index,entry in enumerate(archive):
            require(index<100000 and not entry.issparse())
            name=entry.name
            require(not name.startswith('/') and '..' not in name.split('/'))
            yield archive,entry,os.path.normpath('/'+name)

def verify_directories(data,targets):
    wanted=directories(targets)
    found=set()
    for _,entry,path in members(data):
        if path in wanted:
            require(entry.isdir() and path not in found)
            found.add(path)
    require(found==wanted)

def image_directories(image,targets):
    # Bind layer bytes to the inspected image's uncompressed diff IDs.
    # Refuse ambiguous overlays instead of simulating filesystem extraction.
    wanted=directories(targets)
    found=set()
    data=read_engine(b'/v1.47/images/'+image['Id'].encode()+b'/get')
    manifest=None
    for archive,entry,path in members(data):
        if path=='/manifest.json':
            require(entry.isfile() and manifest is None and entry.size<=LIMIT)
            manifest,=decode(archive.extractfile(entry).read(),True)
    layers=manifest['Layers']
    ids=image['RootFS']['Layers']
    require(len(layers)==len(ids) and len(ids)>0)
    expected=dict(zip(layers,ids))
    require(len(expected)==len(ids))
    remaining=LIMIT*16
    for archive,entry,path in members(data):
        if path[1:] not in expected:
            continue
        require(entry.isfile())
        blob=archive.extractfile(entry).read()
        if blob.startswith(b'\x1f\x8b'):
            with gzip.GzipFile(fileobj=io.BytesIO(blob)) as compressed:
                blob=compressed.read(remaining+1)
        remaining-=len(blob)
        require(remaining>=0 and 'sha256:'+hashlib.sha256(blob).hexdigest()==expected.pop(path[1:]))
        for _,member,name in members(blob):
            parent,base=os.path.split(name)
            # Whiteouts describe removals, never filesystem entries. A directory
            # flag cannot turn a deletion marker into positive path evidence.
            require(not any(part.startswith('.wh.') for part in parent.split('/')))
            if base.startswith('.wh.'):
                require(member.isfile() and member.size==0 and base[4:] not in ('','.','..'))
                if parent=='/' or parent in wanted:
                    require(base!='.wh..wh..opq' and os.path.join(parent,base[4:]) not in wanted)
                continue
            if name in wanted:
                require(member.isdir())
                found.add(name)
    require(not expected and found==wanted)

# The caller excludes competing renames and guest-writable ancestors for
# the lifetime of each grant. Never follow links or create missing sources.
def bind_identity(path):
    require(os.path.samestat(os.stat('/proc/self/ns/mnt'),os.stat('ns/mnt',dir_fd=peer[1])))
    parts=path.split('/')
    require(parts[0]=='' and parts[1] not in ('proc','sys','dev','etc','boot'))
    data=engine['dataRoot']
    require(valid(data) and data.startswith('/') and os.path.realpath(data,strict=True)==data and os.path.isdir(data))
    for control in (root,request['socket'],request['dockerd'],data,'/var/lib/containerd'):
        require(os.path.commonpath([path,control]) not in (path,control))
    with ExitStack() as stack:
        fd=os.open('/',directory_flags)
        stack.callback(os.close,fd)
        # procfs root is the pinned process's magic link, intentionally followed.
        daemon=os.open('root',directory_flags & ~os.O_NOFOLLOW,dir_fd=peer[1])
        stack.callback(os.close,daemon)
        require(os.path.samestat(os.fstat(fd),os.fstat(daemon)) and mount(fd)==mount(daemon))
        proof=[]
        for part in parts[1:]:
            require(part not in ('','.','..'))
            parent=os.fstat(fd)
            require(parent.st_uid==0 and not parent.st_mode & 0o022)
            fd=os.open(part,directory_flags,dir_fd=fd)
            stack.callback(os.close,fd)
            info=os.fstat(fd)
            proof.append([info.st_dev,info.st_ino,mount(fd).decode()])
        return proof

def bind_specs(mounts):
    return [dict(Type='bind',Source=m['source'],Target=m['target'],ReadOnly=m['readonly'],
                 BindOptions=dict(NonRecursive=True,Propagation='rprivate')) for m in mounts]

def check_binds(host,labels,grants):
    saved=json.loads(labels.get(label+'binds','[]'))
    actual=host.get('Mounts') or []
    require(not host.get('Binds') and len(actual)==len(saved))
    for spec,(entry,proof) in zip(actual,saved):
        require(entry in grants and bind_identity(entry['source'])==proof)
        require(spec['Type']=='bind' and spec['Source']==entry['source'] and spec['Target']==entry['target'])
        require(spec.get('ReadOnly',False) is entry['readonly'])
        opts=spec['BindOptions']
        require(opts['NonRecursive'] is True and opts['Propagation']=='rprivate' and not opts.get('CreateMountpoint'))

def template_config(plan,config,body,image):
    host=body['HostConfig']
    labels=body['Labels']
    body['Healthcheck']=dict(Test=['NONE'])
    host['CgroupnsMode']='private'
    require('devcontainer.metadata' not in labels)
    # Preserve image defaults except where the template supplies a literal overlay.
    env={}
    for pair in config.get('Env') or []:
        key,sep,value=pair.partition('=')
        require(sep and key and key not in env)
        env[key]=value
    env.update(plan['env'])
    body['Env']=[k+'='+v for k,v in env.items()]
    body['User']=plan.get('user',config.get('User') or '')
    if plan['init']:
        host['Init']=True
    if plan['mounts']:
        host['Mounts']=bind_specs(plan['mounts'])
        labels[label+'binds']=compact([[m,bind_identity(m['source'])] for m in plan['mounts']])
        image_directories(image,[m['target'] for m in plan['mounts']])
    memory=plan.get('memory')
    if memory is not None:
        total=request['memorySwap']
        page=os.sysconf('SC_PAGE_SIZE')
        if (engine['memoryLimit'] is not True or engine['swapLimit'] is not True or
            os.uname().machine not in ('x86_64','aarch64') or
            memory%page or (total!='unlimited' and total%page) or
            host.get('CgroupParent')!='system.slice' or None in live_pair(None,None)):
            unsupported()
        host.update(Memory=memory,MemorySwap=-1 if total=='unlimited' else total)
    # Only the fixed idle loop is shell text. Authored commands never enter PID 1.
    return ['/bin/sh','-c','trap "exit 0" 15; while sleep 1 & wait $!; do :; done']

def verify_template(item,body,plan):
    config,host=item['Config'],item['HostConfig']
    require(config['Healthcheck']['Test']==['NONE'] and host['CgroupnsMode']=='private')
    require(config['User']==body['User'] and (config.get('Env') or [])==body['Env'])
    require(not host.get('PublishAllPorts') and not host.get('PortBindings'))
    require(not host.get('Privileged') and not host.get('CapAdd'))
    require(bool(host.get('Init'))==plan['init'])
    check_binds(host,body['Labels'],plan['mounts'])
    for key in ('Memory','MemorySwap','CgroupParent'):
        if key in body['HostConfig']:
            require(host[key]==body['HostConfig'][key])
`;
