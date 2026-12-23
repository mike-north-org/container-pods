## Node readers

`readNode` and `readMacosNode` report `bootId` as a lowercase UUID, or omit it
and list `bootId` in `unknowns` if unavailable or malformed. Linux reads the
kernel boot ID; macOS reads `kern.bootsessionuuid`. It describes the executor's
view, which can be virtualized.

`container-pods/readers` provides Linux node readings through a supplied `Exec`
and caller clock, pure parsers, raw CPU deltas between chosen readings, and
container marker observations. Counters are bigint; unavailable fields are
omitted and listed as unknowns. `readNode` samples its clock after the last
source read. `readNodeSources` samples its wall and monotonic clocks on CPU
receipt; compare monotonic values only within the same clock domain.
Sentinel absence requires a successful parent directory listing; a failed or
unexpected listing is unknown. Sentinel contents are never opened.
Process start time is in clock ticks since boot. A guest-bound `Exec` sees the
guest's procfs view, which may be virtualized (for example by LXCFS). Guest CPU
ticks overlap user and nice ticks and must not be counted twice when summing.

`readContainerEvidence` reads only the explicitly selected environment PIDs;
PID 1 cgroup is always observed. Mountinfo is skipped unless `mountInfoPid` is
provided; `self` selects the helper's namespace. Environment filtering and the
regular-file systemd marker read require Perl with Fcntl on the executor. Perl
provides NUL-framed filtering with checked I/O and an inode-checked nonblocking
open without transferring unrelated environment values. A
missing helper or unreadable source is reported as unknown or unavailable.

`readMacosNode(exec, { python, clock })` reads a bare macOS host using stock
`sysctl` and `vm_stat`, and the supplied Python interpreter for Mach host CPU
statistics. It returns logical CPU count, physical memory bytes, cumulative
CPU state ticks, and reported page counts converted to bytes. The 32-bit CPU
ticks can wrap; page counters include cumulative events as well as current
page quantities. Missing common page fields appear in `unknowns` as
`pages.<reported name>`, and a failed page source also reports `pages`.
