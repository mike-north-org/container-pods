/** Bind live CPU control access to the init's mount and cgroup namespaces. */
import { cgroupMountAwk } from './cgroup-mountinfo.js';
import { stateJsonAwk } from './state-json.js';

/** The inner process resolves every control path in the container's own view. */
export const namespaceWriteScript = `set -eu
fail() { printf '%s\n' "$1" >&2; exit 1; }
weight=$1
mountinfo=$2
control=$3
fd_root=$4
case "$weight" in ''|*[!0-9]*) fail 'Invalid weight digits' ;; esac
test "\${#weight}" -le 5 || fail 'Invalid weight length'
if ! test "$weight" -ge 1 || ! test "$weight" -le 10000; then fail 'Invalid weight range'; fi
awk '${cgroupMountAwk}' < "$mountinfo" || fail 'Invalid cgroup mount'
exec 4< "$control" || fail 'Cannot open cpu.weight'
exec 5<> "$fd_root/4" || fail 'Cannot open cpu.weight for writing'
printf '%s\n' "$weight" >&5 || fail 'Cannot write cpu.weight'
exec 6< "$fd_root/5" || fail 'Cannot reopen cpu.weight'
IFS= read -r observed <&6 || fail 'Cannot read cpu.weight'
extra=
if IFS= read -r extra <&6 || test -n "$extra"; then fail 'Ambiguous cpu.weight read-back'; fi
test "$observed" = "$weight" || fail 'CPU weight read-back mismatch'`;

/** Shell quoting protects the fixed trusted inner program from outer expansion. */
const inner = `'${namespaceWriteScript.replaceAll("'", "'\\''")}'`;

/** Pin and reconfirm init before entering its namespaces with host capabilities. */
export const namespacePreflightScript = `set -eu
fail() { printf '%s\n' "$1" >&2; exit 1; }
proc=$1
pid=$2
socket=$3
state_url=$4
fd_root=$5
weight=\${6-}
test -n "$proc" && test -n "$socket" && test -n "$state_url" && test -n "$fd_root" || fail 'Incomplete init evidence'
case "$pid" in ''|0|1|0*|*[!0-9]*) fail 'Invalid init PID' ;; esac
test -d "$proc/$pid" || fail 'Cannot pin init'
exec 3< "$proc/$pid" || fail 'Cannot pin init'
state=$(curl -q --silent --show-error --fail --connect-timeout 10 --max-time 60 --noproxy '*' --unix-socket "$socket" "$state_url") || fail 'Cannot confirm init state'
printf '%s\n' "$state" | awk -v pid="$pid" '${stateJsonAwk}' || fail 'Init changed or stopped'
command -v nsenter >/dev/null 2>&1 || fail 'nsenter unavailable'
nsenter --mount="$fd_root/3/ns/mnt" --cgroup="$fd_root/3/ns/cgroup" -- sh -c ${inner} namespace-write "$weight" /proc/self/mountinfo /sys/fs/cgroup/cpu.weight /proc/self/fd || fail 'Namespace entry or CPU weight operation failed'`;
