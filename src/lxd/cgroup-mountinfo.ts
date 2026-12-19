/** Validate the cgroup namespace mount using the pinned init's mount table. */

/** Require a unique root cgroup2 mount without a shadowing cpu.weight mount. */
export const cgroupMountAwk = String.raw`
{
  if (NF < 10) { bad=1; next }
  mount=$5
  if (mount == "/sys/fs/cgroup") {
    roots++
    if ($4 != "/") bad=1
    separators=0; kind=""
    for (i=7; i<=NF; i++) if ($i == "-") { separators++; kind=$(i+1) }
    if (separators != 1 || kind != "cgroup2") bad=1
  }
  if (mount == "/sys/fs/cgroup/cpu.weight" || index(mount,"/sys/fs/cgroup/cpu.weight/") == 1) bad=1
  if (target != "" && index(mount,"/sys/fs/cgroup/") == 1 && (mount == target || index(target,mount "/") == 1 || index(mount,target "/") == 1)) bad=1
}
END { if (bad || roots != 1) exit 1 }`;
