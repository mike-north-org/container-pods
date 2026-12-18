/** Observe a guest through the socket selected for the instance API. */

/** Force-local bypasses client remote configuration, including snap overrides. */
export const pinnedExecScript = `LXD_SOCKET="$1" LXC_ALIASES=1 lxc --force-local --project "$2" exec --force-noninteractive "local:$3" -- cat /sys/fs/cgroup/cpu.weight`;
