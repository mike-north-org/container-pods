/** Host-side CPU-weight writes require a verified cgroup and a stable init process. */
import { stateJsonAwk } from './state-json.js';

/** The shell helper must fail closed if its host observations cannot be verified. */
export const liveCpuWeightScript = `set -eu
root=$1
payload=$2
weight=$3
mountinfo=\${4-}
proc=\${5-}
pid=\${6-}
socket=\${7-}
state_url=\${8-}
fd_root=\${9-/proc/self/fd}
project=\${10-}
name=\${11-}
if test -n "$proc" && test -n "$pid"; then
  case "$pid" in *[!0-9]*|'') exit 1 ;; esac
  if ! test -d "$proc/$pid"; then
    printf '%s\n' 'Cannot pin init' >&2
    exit 1
  fi
  exec 3< "$proc/$pid"
  if test -n "$socket" && test -n "$state_url"; then
    state=$(curl -q --silent --show-error --fail --noproxy '*' --unix-socket "$socket" "$state_url")
    if ! printf '%s\n' "$state" | awk -v pid="$pid" '${stateJsonAwk}'; then
      printf '%s\n' 'Init changed' >&2
      exit 1
    fi
    test -n "$project" && test -n "$name" || exit 1
    read_host() { while IFS= read -r line || test -n "$line"; do printf '%s\n' "$line"; done < "$fd_root/3/cgroup"; }
    before=$(read_host) || exit 1
    guest=$(LXD_SOCKET="$socket" LXC_ALIASES=1 lxc --force-local --project "$project" exec --force-noninteractive "local:$name" -- cat /proc/1/cgroup) || exit 1
    after=$(read_host) || exit 1
    if test "$before" != "$after"; then printf '%s\n' 'Host membership changed' >&2; exit 1; fi
    payload=$(printf '%s\n%s\n' "$before" "$guest" | awk -v expected="$payload" '
      function valid(path, count, components, i) {
        if (path == "/") return 1
        if (substr(path,1,1) != "/") return 0
        count=split(substr(path,2),components,"/")
        for (i=1;i<=count;i++) if (components[i] !~ /^[A-Za-z0-9_.:@-]+$/ || components[i] == "." || components[i] == "..") return 0
        return 1
      }
      NR == 1 { host=$0; next }
      NR == 2 { guest=$0; next }
      { bad=1 }
      END {
        if (bad || NR != 2 || substr(host,1,4) != "0::/" || substr(guest,1,4) != "0::/") exit 1
        host=substr(host,4); guest=substr(guest,4)
        if (!valid(host) || !valid(guest)) exit 1
        if (guest == "/") root=host
        else {
          if (length(host) <= length(guest) || substr(host,length(host)-length(guest)+1) != guest) exit 1
          root=substr(host,1,length(host)-length(guest))
        }
        n=split(substr(root,2),parts,"/")
        for (i=1;i<=n;i++) if (parts[i] !~ /^[A-Za-z0-9_.:@-]+$/ || parts[i] == "." || parts[i] == "..") exit 1
        last=parts[n]; suffix=substr(last,length(expected)+2)
        if (last != expected && !(index(last,expected "-") == 1 && suffix ~ /^[1-9][0-9]*$/)) exit 1
        print substr(root,2)
      }
    ') || { printf '%s\n' 'Invalid membership' >&2; exit 1; }
  fi
fi
case "$payload" in
  ''|/*|*..*|*//*|*[!A-Za-z0-9_./:@-]*) exit 1 ;;
esac
test -d "$root"
test ! -L "$root"
path=$root
old_ifs=$IFS
IFS=/
set -- $payload
IFS=$old_ifs
for part do
  path=$path/$part
  if test -L "$path"; then
    printf '%s\n' 'Symlink in cgroup path' >&2
    exit 1
  fi
  test -d "$path"
done
if test -n "$mountinfo"; then
  awk -v root="$root" -v target="$path" '
    {
      mount = $5
      if (index(mount, "\\\\") != 0 && (mount == root || index(mount, root "/") == 1)) { print "Ambiguous mount path" > "/dev/stderr"; bad = 1 }
      if (index(mount, root "/") == 1 && (mount == target || index(mount, target "/") == 1 || index(target, mount "/") == 1)) { print "Mount below cgroup" > "/dev/stderr"; bad = 1 }
      if (mount == root) { roots++; if ($4 != "/") { print "Invalid cgroup mount root" > "/dev/stderr"; bad=1 } }
      for (i = 6; i <= NF; i++) if ($i == "-" && $(i+1) == "cgroup2" && mount == root) found++
    }
    END { if (bad || roots != 1 || found != 1) exit 1 }
  ' "$mountinfo"
fi
if test -z "$mountinfo" || test -z "$proc" || test -z "$pid" || test -z "$socket" || test -z "$state_url"; then
  printf '%s\n' 'Incomplete cgroup evidence' >&2
  exit 1
fi
case "$weight" in ''|*[!0-9]*) exit 1 ;; esac
if test "\${#weight}" -gt 5; then exit 1; fi
if ! test "$weight" -ge 1 || ! test "$weight" -le 10000; then exit 1; fi
test ! -L "$path/cpu.weight"
test -f "$path/cpu.weight"
exec 4< "$path"
printf '%s\n' "$weight" > "$fd_root/4/cpu.weight"`;
