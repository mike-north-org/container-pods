/** POSIX awk validation of the state envelope used while the init fd is pinned. */

/** Accept only a complete JSON response with matching, unique metadata fields. */
export const stateJsonAwk = String.raw`
function ws() { while (substr(s, p, 1) ~ /[ \t\r\n]/ && p <= n) p++ }
function string(    out,c,e,hex) {
  if (substr(s,p,1) != "\"") { bad=1; return "" }
  p++; out=""
  while (p <= n) {
    c=substr(s,p++,1)
    if (c == "\"") return out
    if (c == "\\") {
      if (p > n) { bad=1; return "" }
      e=substr(s,p++,1)
      if (index("\"\\/bfnrtu",e) == 0) { bad=1; return "" }
      if (e == "u") {
        hex=substr(s,p,4)
        if (length(hex) != 4 || hex !~ /^[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]$/) { bad=1; return "" }
        p+=4; out=out c e hex
      } else out=out c e
    } else {
      if (c ~ /[[:cntrl:]]/) { bad=1; return "" }
      out=out c
    }
  }
  bad=1; return ""
}
function value(depth, meta, key,    c,v,start) {
  ws(); c=substr(s,p,1)
  if (meta && (key == "status" || key == "pid") && (c == "{" || c == "[")) { bad=1; return }
  if (c == "{") { object(depth+1, depth == 1 && key == "metadata"); return }
  if (c == "[") { array(depth+1); return }
  if (c == "\"") {
    v=string()
    if (meta && key == "status") status=v
    if (meta && key == "pid") bad=1
    return
  }
  start=p
  while (p <= n && substr(s,p,1) !~ /[ \t\r\n,}\]]/) p++
  v=substr(s,start,p-start)
  if (v !~ /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/ && v != "true" && v != "false" && v != "null") bad=1
  if (meta && key == "pid") { if (v !~ /^[1-9][0-9]*$/) bad=1; observed=v }
  if (meta && key == "status") bad=1
}
function object(depth, meta,    key,c) {
  p++; ws()
  if (substr(s,p,1) == "}") { p++; return }
  while (!bad && p <= n) {
    ws(); key=string(); ws()
    if (index(key,"\\") > 0) { bad=1; return }
    if (substr(s,p++,1) != ":") { bad=1; return }
    if (depth == 1 && key == "metadata") metadata++
    if (meta && key == "status") statuses++
    if (meta && key == "pid") pids++
    value(depth,meta,key); ws(); c=substr(s,p++,1)
    if (c == "}") return
    if (c != ",") { bad=1; return }
  }
  bad=1
}
function array(depth,    c) {
  p++; ws()
  if (substr(s,p,1) == "]") { p++; return }
  while (!bad && p <= n) {
    value(depth,0,""); ws(); c=substr(s,p++,1)
    if (c == "]") return
    if (c != ",") { bad=1; return }
  }
  bad=1
}
{ s=s $0 "\n" }
END {
  n=length(s); p=1; ws()
  if (substr(s,p,1) != "{") exit 1
  object(1,0); ws()
  if (bad || p <= n || metadata != 1 || statuses != 1 || pids != 1 || status != "Running" || observed != pid) exit 1
}`;
