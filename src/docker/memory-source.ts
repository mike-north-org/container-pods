/** Paired memory updates and descriptor-relative Linux cgroup observations. */
import { cgroupSource } from './cgroup-source.js';
import { scopePrelude } from './scope-source.js';

/**
 * Hold the scope lock from reselection through both readbacks. The trusted
 * host owns procfs, the unified root and the daemon's cgroup namespace.
 * @see https://docs.kernel.org/admin-guide/cgroup-v2.html
 * @see https://docs.docker.com/engine/containers/runmetrics/
 * @internal
 */
export const memorySource =
  scopePrelude +
  cgroupSource +
  String.raw`
require(action=='memory')
name = request['name']
memory = request['memory']
choice = request['memorySwap']
total = -1 if choice=='unlimited' else choice
wanted = (memory,total)
limits = (str(memory),'max' if total==-1 else str(total-memory))
def version(selected):
    ident = selected[0]
    item = read_engine(b'/v1.47/containers/'+ident.encode()+b'/json')
    # Moby may resolve a vanished full ID as another container's name.
    # Do not evaluate that container's authority before locked reselection.
    require(item['Id']==ident)
    require(checked(item)==(name,selected))
    state = item['State']
    status = state['Status']
    require(status in ('created','exited','running','paused','restarting'))
    require(state['Running'] is (status in ('running','paused','restarting')))
    require(state['Paused'] is (status=='paused'))
    require(state['Dead'] is False and state['Restarting'] is (status=='restarting'))
    pid,stamp = state['Pid'],state['StartedAt']
    require(type(pid) is int and valid(stamp))
    if status in ('running','paused'):
        require(pid>0 and not stamp.startswith('0001-'))
    host = item['HostConfig']
    parent = host.get('CgroupParent')
    runtime = host.get('Runtime')
    stored = host['Memory'],host['MemorySwap']
    require(all(type(v) is int and -1<=v<2**53 for v in stored))
    return (status,pid,stamp,parent,runtime),stored

def restricted(selected,prior):
    # These observations are provisional. Only the locked comparison below
    # can turn them into an outcome, even for static placement restrictions.
    ident,labels = selected
    run,old = prior
    page = os.sysconf('SC_PAGE_SIZE')
    if (os.uname().machine not in ('x86_64','aarch64') or
            engine['memoryLimit'] is not True or engine['swapLimit'] is not True or
            memory<6*1024*1024 or memory%page or
            (total!=-1 and (total<memory or total%page)) or
            labels.get(label+'memory-swap')!=str(choice) or
            run[4] not in (None,'','runc') or engine['cgroupDriver']!='systemd' or
            run[3]!='system.slice' or (old!=(0,0) and old[1]!=total)):
        return True
    # Init may exit before POST. Always prove next-start delegation first.
    restriction = None in live_pair(ident,None)
    if not restriction:
        if run[0] in ('running','paused'):
            existing = live_pair(ident,run[1])
            restriction = None in existing or (total==-1 and existing[1]!='max')
    return restriction

def preflight(selected,prior):
    # Re-observation can establish conflict after an error, never restore
    # permission to write. No disconnection can certify unsupported.
    restriction = None
    try:
        if selected and prior and inventory(name).get(name)==selected:
            restriction = restricted(selected,prior)
    except Replacement:
        raise
    except Exception:
        pass
    try:
        if inventory(name).get(name)!=selected:
            return 'conflict'
        # Locked selection already checked any explicit expected ID. Two
        # absent snapshots without one show no target and no observed drift.
        if selected is None:
            return 'preflight'
        current = version(selected)
        check_daemon()
    except Replacement:
        raise
    except Exception:
        if inventory(name).get(name)!=selected:
            return 'conflict'
        if selected and prior and version(selected)!=prior:
            return 'conflict'
        return 'preflight'
    if prior is None:
        return 'preflight'
    if current!=prior:
        return 'conflict'
    if current[0][0]=='restarting':
        return 'conflict'
    if restriction is None:
        return 'preflight'
    if restriction:
        return 'unsupported'
    return None

def classify(ack,stored,live,stable,running):
    if not stable:
        return 'uncertain'
    # A failed update can change live swap alone. Even unchanged stored
    # limits cannot establish that a disconnected POST had no effect.
    if not ack:
        return 'uncertain-stored' if stored==wanted else 'uncertain'
    if stored!=wanted:
        return 'persistence'
    if any(actual is not None and actual!=target for actual,target in zip(live,limits)):
        return 'contradiction'
    return 'enforced' if running and live==limits else 'stored'

def change(selected,prior):
    refusal = preflight(selected,prior)
    if refusal:
        return refusal
    ident = selected[0]
    run = prior[0]
    ack = False
    try:
        body = json.dumps(dict(Memory=memory,MemorySwap=total)).encode()
        response = read_engine(b'/v1.47/containers/'+ident.encode()+b'/update',b'POST',body)
        ack = response['Warnings'] in (None,[])
    except Exception:
        if not dispatched:
            raise
    # A rejected or interrupted update can leave only one half changed.
    # Attempt independent readbacks even after errors. Never retry or undo.
    observed = None
    stored = None
    live = (None,None)
    stable = False
    try:
        observed,stored = version(selected)
        stable = observed==run
    except Exception:
        pass
    if observed is not None and observed[0] in ('running','paused'):
        try:
            live = live_pair(ident,observed[1])
        except Exception:
            stable = False
    try:
        final = version(selected)
        stable = stable and final==(run,stored) and inventory(name).get(name)==selected
        check_daemon()
    except Exception:
        stable = False
    return classify(ack,stored,live,stable,run[0]=='running')

def apply():
    try:
        selected = inventory(name).get(name)
    except Exception:
        # Name inspect and the label index may straddle replacement. A fresh
        # locked lookup can establish conflict, never authorize a write.
        with locked(name):
            inventory(name)
            return 'preflight'
    try:
        prior = version(selected) if selected else None
    except Exception:
        # A full-ID inspect can lose the race with removal. Let locked
        # selection distinguish replacement from a failed snapshot.
        prior = None
    with locked(name):
        return change(selected,prior)

try:
    result = apply()
except Exception:
    result = 'uncertain' if dispatched else 'preflight'
reply(result)
`;
