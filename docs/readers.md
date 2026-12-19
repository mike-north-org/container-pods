## Node readers

`container-pods/readers` provides Linux node readings through a supplied `Exec`
and caller clock, pure parsers, raw CPU deltas between chosen readings, and
container marker observations. Counters are bigint; unavailable fields are
omitted and listed as unknowns. The clock is sampled after the last source read.
Sentinel absence requires a successful parent directory listing; a failed or
unexpected listing is unknown. Sentinel contents are never opened.
Process start time is in clock ticks since boot. A guest-bound `Exec` sees the
guest's procfs view, which may be virtualized (for example by LXCFS). Guest CPU
ticks overlap user and nice ticks and must not be counted twice when summing.
