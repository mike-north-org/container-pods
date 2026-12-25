/** Node-side template configuration shares the lifecycle lock and pinned daemon. */

/** Prepare and verify immutable creation inputs without executing any authored hooks. @internal */
export const templateCreateSource = String.raw`
# The caller excludes competing renames and guest-writable ancestors for
# the lifetime of each grant. Never follow links or create missing sources.
def bind_identity(path):
    require(os.path.samestat(os.stat('/proc/self/ns/mnt'),os.stat('ns/mnt',dir_fd=peer[1])))
    parts=path.split('/')
    require(parts[0]=='' and parts[1] not in ('proc','sys','dev','etc','boot'))
    for control in (root,request['socket'],request['dockerd'],'/var/lib/docker','/var/lib/containerd'):
        require(os.path.commonpath([path,control]) not in (path,control))
    with ExitStack() as stack:
        fd=os.open('/',directory_flags)
        stack.callback(os.close,fd)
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

def template_config(plan,config,body):
    host=body['HostConfig']
    labels=body['Labels']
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
    require(config['User']==body['User'] and (config.get('Env') or [])==body['Env'])
    require(not host.get('PublishAllPorts') and not host.get('PortBindings'))
    require(not host.get('Privileged') and not host.get('CapAdd'))
    require(bool(host.get('Init'))==plan['init'])
    check_binds(host,body['Labels'],plan['mounts'])
    for key in ('Memory','MemorySwap','CgroupParent'):
        if key in body['HostConfig']:
            require(host[key]==body['HostConfig'][key])
`;
