/** Match stable host and cgroup-namespace observations to a liblxc payload. */
export const cgroupMembershipAwk = String.raw`
function valid(path, count, components, i) {
  if (path == "/") return 1
  if (substr(path,1,1) != "/") return 0
  count=split(substr(path,2),components,"/")
  for (i=1;i<=count;i++) if (components[i] !~ /^[A-Za-z0-9_.:@-]+$/ || components[i] == "." || components[i] == "..") return 0
  return 1
}
function matches(component, suffix) {
  if (component == expected) return 1
  if (index(component,expected "-") != 1) return 0
  suffix=substr(component,length(expected)+2)
  return suffix ~ /^[1-9][0-9]*$/ && length(suffix) <= 3
}
{ records[NR]=$0 }
END {
  if (NR != 4 || records[1] != records[3] || records[2] != records[4]) exit 1
  if (substr(records[1],1,4) != "0::/" || substr(records[2],1,4) != "0::/") exit 1
  host=substr(records[1],4); relative=substr(records[2],4)
  if (!valid(host) || !valid(relative)) exit 1
  if (relative == "/") root=host
  else {
    if (length(host) <= length(relative) || substr(host,length(host)-length(relative)+1) != relative) exit 1
    root=substr(host,1,length(host)-length(relative))
  }
  if (!valid(root) || root == "/") exit 1
  n=split(substr(root,2),parts,"/"); last=parts[n]
  if (!matches(last)) exit 1
  for (i=1;i<n;i++) if (matches(parts[i])) exit 1
  print substr(root,2)
}`;
