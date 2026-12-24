/** Bind one-shot Engine statistics to the same run on both sides of collection. */
import { scopePrelude } from './scope-source.js';

/**
 * The Linux stats API already reports nanoseconds and charged bytes.
 * @see https://github.com/moby/moby/blob/docker-v29.10.1/daemon/stats_unix.go
 * @see https://github.com/moby/moby/blob/docker-v29.10.1/api/types/container/stats.go
 * @internal
 */
export const sampleSource =
  scopePrelude +
  String.raw`
from datetime import datetime
import select
require(action=='samples' and engine['os']=='linux')

def timestamp(value):
    # Retain all nine fractional digits when excluding a previous run.
    match = re.fullmatch(r'(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)',value)
    require(match and not value.startswith('0001-'))
    zone = match[3] if match[3]!='Z' else '+00:00'
    return datetime.fromisoformat(match[1]+zone), (match[2] or '').ljust(9,'0')

def run_token(item):
    state = item['State']
    require(state['Status']=='running' and state['Running'] is True)
    require(all(state[k] is False for k in ('Paused','Restarting','Dead')))
    pid = state['Pid']
    require(type(pid) is int and pid>0)
    return pid,timestamp(state['StartedAt'])

def empty_stats(stats):
    # The pinned daemon emits zero-valued Go structs on task lookup loss.
    # Match only their documented defaults, never discard contradictory data.
    zero = '0001-01-01T00:00:00Z'
    cpu = dict(cpu_usage=dict(total_usage=0,usage_in_kernelmode=0,usage_in_usermode=0),
               throttling_data=dict(periods=0,throttled_periods=0,throttled_time=0))
    blk = {key:None for key in ('io_service_bytes_recursive','io_serviced_recursive',
           'io_queue_recursive','io_service_time_recursive','io_wait_time_recursive',
           'io_merged_recursive','io_time_recursive','sectors_recursive')}
    defaults = dict(os_type='linux',read=zero,preread=zero,num_procs=0,cpu_stats=cpu,
                    precpu_stats=cpu,memory_stats={},pids_stats={},storage_stats={},blkio_stats=blk)
    def matches(value,expected):
        if type(value) is not type(expected):
            return False
        if isinstance(value,dict):
            return all(k in expected and matches(v,expected[k]) for k,v in value.items())
        return value==expected
    require(matches({k:v for k,v in stats.items() if k not in ('id','name')},defaults))
    return {}

def counters(stats,ident,name,token):
    # Windows CPU totals use 100-nanosecond units. Only Linux counters apply.
    require(stats.get('os_type','linux')=='linux')
    require(stats['id']==ident and stats['name']==prefix+name)
    if stats['read']=='0001-01-01T00:00:00Z':
        return empty_stats(stats)
    require(timestamp(stats['read'])>=token[1])
    usage = stats.get('cpu_stats',{}).get('cpu_usage',{})
    memory = stats.get('memory_stats',{})
    require(type(usage) is dict and type(memory) is dict)
    result = {}
    if 'total_usage' in usage:
        cpu = usage['total_usage']
        require(type(cpu) is int and 0<=cpu<2**64)
        # Moby serializes the zero-value CPU struct even without CPU metrics.
        if cpu:
            result['cpu'] = str(cpu)
    if 'usage' in memory:
        size = memory['usage']
        require(type(size) is int and 0<=size<2**53)
        if size:
            result['memory'] = size
    return result

def member(pid,ident):
    # Reject a PID reused before pidfd_open, including a different task in
    # the same cgroup. The managed container has its own PID namespace.
    with open('/proc/%d/status'%pid,'rb') as status:
        nested, = [line.split()[1:] for line in status if line.startswith(b'NSpid:')]
    with open('/proc/%d/cgroup'%pid,'rb') as groups:
        group = groups.read(8192)
    return nested==[str(pid).encode(),b'1'] and group in (
        ('0::/docker/'+ident+'\n').encode(),
        ('0::/system.slice/docker-'+ident+'.scope\n').encode())

def alive(handle,pid,ident):
    try:
        poll = select.poll()
        poll.register(handle,select.POLLIN)
        return member(pid,ident) and not poll.poll(0)
    except (OSError,ValueError):
        return False

def sample(name):
    selected = inventory(name).get(name)
    actual = selected[0] if selected else None
    if 'expected' in request and actual!=request['expected']:
        return dict(replaced=actual)
    require(selected is not None)
    ident = selected[0]
    path = b'/v1.47/containers/'+ident.encode()
    before = read_engine(path+b'/json')
    require(checked(before)==(name,selected))
    state = before['State']
    if state['Status'] in ('created','exited','paused'):
        require(state['Running'] is (state['Status']=='paused'))
        require(state['Paused'] is (state['Status']=='paused'))
        require(state['Dead'] is False and state['Restarting'] is False)
        return {}
    token = run_token(before)
    if not request.get('dockerd'):
        return {}
    try:
        handle = os.pidfd_open(token[0])
    except (AttributeError,OSError,OverflowError):
        return {}
    try:
        if not alive(handle,token[0],ident):
            return {}
        result = collect(name,selected,path,token)
        return result if alive(handle,token[0],ident) else {}
    finally:
        os.close(handle)

def collect(name,selected,path,token):
    ident = selected[0]
    stats = read_engine(path+b'/stats?stream=false&one-shot=true')
    after = read_engine(path+b'/json')
    require(checked(after)==(name,selected))
    require(run_token(after)==token)
    return counters(stats,ident,name,token)

with locked(request['name']):
    result = sample(request['name'])
reply(result)
`;
