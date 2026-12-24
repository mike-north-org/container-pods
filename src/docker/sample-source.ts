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

def counters(stats,ident,name,token):
    require(stats['id']==ident and stats['name']==prefix+name)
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
        result['memory'] = size
    return result

def sample(name):
    selected = inventory(name)[name]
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
    stats = read_engine(path+b'/stats?stream=false&one-shot=true')
    after = read_engine(path+b'/json')
    require(checked(after)==(name,selected))
    require(run_token(after)==token)
    return counters(stats,ident,name,token)

with locked(request['name']):
    result = sample(request['name'])
reply(result)
`;
