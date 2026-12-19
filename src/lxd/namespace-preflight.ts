/** Resolve and update a payload control solely through host procfs and cgroupfs. */
import { cgroupMountAwk } from './cgroup-mountinfo.js';
import { cgroupMembershipAwk } from './cgroup-membership.js';
import { stateJsonAwk } from './state-json.js';

/** Read the pinned process membership without allowing fd inheritance to utilities. */
const relativeRead = `while IFS= read -r line || test -n "$line"; do printf '%s\\n' "$line"; done < "$1/3/cgroup"`;
const quotedRead = `'${relativeRead.replaceAll("'", "'\\''")}'`;

/** Reconfirm init, compare namespace views, and use a pinned host control file. */
export const namespacePreflightScript = `set -eu
fail() { printf '%s\n' "$1" >&2; exit 1; }
proc=$1; pid=$2; socket=$3; state_url=$4; fd_root=$5; weight=$6; expected=$7; mountinfo=$8; hierarchy=$9
test -n "$proc" && test -n "$socket" && test -n "$state_url" && test -n "$fd_root" || fail 'Incomplete init evidence'
case "$pid" in ''|0|1|0*|*[!0-9]*) fail 'Invalid init PID' ;; esac
case "$weight" in ''|*[!0-9]*) fail 'Invalid weight digits' ;; esac
test "\${#weight}" -le 5 || fail 'Invalid weight length'
if ! test "$weight" -ge 1 || ! test "$weight" -le 10000; then fail 'Invalid weight range'; fi
exec 9>&2
(
  exec 2>/dev/null
  exec 3< "$proc/$pid" || exit 90
  exec 2>&9
  state=$(curl -q --silent --show-error --fail --connect-timeout 10 --max-time 60 --noproxy '*' --unix-socket "$socket" "$state_url") || fail 'Cannot confirm init state'
  printf '%s\n' "$state" | awk -v pid="$pid" '${stateJsonAwk}' || fail 'Init changed or stopped'
  command -v nsenter >/dev/null 2>&1 || fail 'nsenter unavailable'
  host_read() { while IFS= read -r line || test -n "$line"; do printf '%s\n' "$line"; done < "$fd_root/3/cgroup"; }
  relative_read() { nsenter --cgroup="$fd_root/3/ns/cgroup" -- sh -c ${quotedRead} membership "$fd_root"; }
  h1=$(host_read && printf x) || fail 'Cannot read host membership'
  r1=$(relative_read && printf x) || fail 'Cannot read namespace membership'
  h2=$(host_read && printf x) || fail 'Cannot reread host membership'
  r2=$(relative_read && printf x) || fail 'Cannot reread namespace membership'
  root=$(printf '%s%s%s%s' "\${h1%x}" "\${r1%x}" "\${h2%x}" "\${r2%x}" | awk -v expected="$expected" '${cgroupMembershipAwk}') || fail 'Invalid or changed membership'
  awk -v target="/sys/fs/cgroup/$root" '${cgroupMountAwk}' < "$mountinfo" || fail 'Invalid host cgroup mount'
  test -d "$hierarchy/$root" || fail 'Payload directory unavailable'
  (
    exec 2>/dev/null
    exec 4< "$hierarchy/$root/cpu.weight" || exit 91
    exec 2>&9
    (
      exec 2>/dev/null
      exec 5<> "$fd_root/4" || exit 92
      exec 2>&9
      printf '%s\n' "$weight" >&5 || fail 'Cannot write cpu.weight'
      (
        exec 2>/dev/null
        exec 6< "$fd_root/5" || exit 93
        exec 2>&9
        IFS= read -r observed <&6 || fail 'Cannot read cpu.weight'
        extra=
        if IFS= read -r extra <&6 || test -n "$extra"; then fail 'Ambiguous cpu.weight read-back'; fi
        test "$observed" = "$weight" || fail 'CPU weight read-back mismatch'
      ) || { status=$?; if test "$status" -eq 2 || test "$status" -eq 93; then fail 'Cannot reopen cpu.weight for reading'; fi; exit "$status"; }
    ) || { status=$?; if test "$status" -eq 2 || test "$status" -eq 92; then fail 'Cannot open cpu.weight for writing'; fi; exit "$status"; }
  ) || { status=$?; if test "$status" -eq 2 || test "$status" -eq 91; then fail 'Cannot open cpu.weight'; fi; exit "$status"; }
) || { status=$?; if test "$status" -eq 2 || test "$status" -eq 90; then fail 'Cannot pin init'; fi; exit "$status"; }`;
