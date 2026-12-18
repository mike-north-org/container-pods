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
    membership=$(while IFS= read -r line || test -n "$line"; do printf '%s\n' "$line"; done < "$fd_root/3/cgroup") || exit 1
    payload=$(printf '%s\n' "$membership" | awk -v expected="$payload" '
      NR != 1 { bad=1 }
      NR == 1 {
        if (substr($0,1,4) != "0::/") { bad=1; next }
        n=split(substr($0,5),parts,"/"); found=0
        for (i=1;i<=n;i++) {
          if (parts[i] !~ /^[A-Za-z0-9_.:@-]+$/ || parts[i] == "." || parts[i] == "..") bad=1
          suffix=substr(parts[i],length(expected)+2)
          if (parts[i] == expected || (index(parts[i],expected "-") == 1 && suffix ~ /^[1-9][0-9]*$/)) { found++; last=i }
        }
        if (found != 1 || n-last > 1) bad=1
        for (i=1;i<=last;i++) result=result (i==1 ? "" : "/") parts[i]
      }
      END { if (bad || NR != 1) exit 1; print result }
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
if test "$weight" -lt 1 || test "$weight" -gt 10000; then exit 1; fi
test ! -L "$path/cpu.weight"
test -f "$path/cpu.weight"
exec 4< "$path"
printf '%s\n' "$weight" > "$fd_root/4/cpu.weight"`;
