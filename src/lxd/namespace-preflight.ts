/** Validate the pinned init's cgroup mount without trusting guest-provided paths. */
import { cgroupMountAwk } from './cgroup-mountinfo.js';
import { stateJsonAwk } from './state-json.js';

/** Verify instance identity and its visible namespace mount before accessing controls. */
export const namespacePreflightScript = `set -eu
proc=$1
pid=$2
socket=$3
state_url=$4
fd_root=$5
weight=\${6-}
test -n "$proc" && test -n "$socket" && test -n "$state_url" && test -n "$fd_root" || exit 1
case "$pid" in ''|0|1|0*|*[!0-9]*) printf '%s\n' 'Invalid init PID' >&2; exit 1 ;; esac
test -d "$proc/$pid"
exec 3< "$proc/$pid"
state=$(curl -q --silent --show-error --fail --connect-timeout 10 --max-time 60 --noproxy '*' --unix-socket "$socket" "$state_url")
printf '%s\n' "$state" | awk -v pid="$pid" '${stateJsonAwk}'
awk '${cgroupMountAwk}' < "$fd_root/3/mountinfo"
path="$fd_root/3/root"
for component in sys fs cgroup; do
  path="$path/$component"
  test ! -L "$path"
  test -d "$path"
done
test ! -L "$path/cpu.weight"
test -f "$path/cpu.weight"
  case "$weight" in ''|*[!0-9]*) exit 1 ;; esac
  test "\${#weight}" -le 5
  if ! test "$weight" -ge 1 || ! test "$weight" -le 10000; then exit 1; fi
  exec 4<> "$path/cpu.weight"
  printf '%s\n' "$weight" >&4
  exec 5< "$fd_root/4"
  IFS= read -r observed <&5
  extra=
  if IFS= read -r extra <&5 || test -n "$extra"; then exit 1; fi
  test "$observed" = "$weight"`;
