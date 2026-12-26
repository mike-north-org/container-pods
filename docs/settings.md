## Settings data

`driver.apply(name, request)` accepts a parsed request and applies each setting
independently, without rounding or rescaling. Each set or clear has an outcome:
`enforced` means observed in effect, `configured-only` means stored but not
observed in effect, `conflict` means the instance changed before the write,
`failed` reports a write error whose effects can be uncertain, and `unsupported` means
the driver cannot express the setting exactly and did not write it. Leave and
omitted settings have no outcome. LXD supports memory limits and CPU weight;
instance nice and extensions are unsupported. CPU weight uses the exact cgroup v2
range 1–10000. An enforced result means the persistent configuration and live
weight were observed at apply time. LXD may rewrite the live weight; callers
must re-apply after changing instance CPU limits. CPU weight is unsupported if
an attached profile supplies `raw.lxc`, if `limits.cpu.priority` is set, or if
the project blocks low-level container configuration. Clear removes the local
weight assignment and restores the live cgroup default of 100. Live CPU
enforcement requires a local Unix-socket remote, util-linux `nsenter`, and permission to
write host cgroup files. The helper enters only the pinned init's cgroup namespace
to compare membership with host observations, and writes on the host cgroup mount.
Container root can race init between cgroups during the four reads. The target is
constrained to an ancestor or the current cgroup with the payload name, and the
value written is always the caller's requested weight. A host
root adversary racing the write is outside the threat model. Memory limits apply to containers with hard enforcement. Values
must be positive multiples of 4096 bytes on x86_64 and
s390x, and 65536 bytes on other or unknown architectures. Clear removes the
local limit and is unsupported when an attached profile supplies a limit.
After clear, LXD reports configured-only because its state API cannot distinguish
an unlimited cgroup from an unreadable one. An enforced result describes the
instance's own observed limit; ancestor cgroups can impose a lower ceiling.
LXD may also adjust the runtime swap limit when memory changes.
Conditional LXD HTTP requests use a 10-second connection timeout and a 60-second
transfer timeout; the client identity query has a 60-second deadline, and
asynchronous operation waits ask the server for at most 45 seconds.
Conditional instance writes require LXD 5.18 or later, or the 5.0.3 backport;
the version is checked on the member hosting the instance, and settings are
`unsupported` on an older server. If the memory write is confirmed and the CPU
weight step then fails, `apply` returns CPU weight as `failed` with the memory
outcome; its configuration or live weight may have changed.
An uncertain write is not retried and may already have committed.
The instance description is preserved from the read, but LXD's ETag excludes it;
a concurrent description-only edit can therefore be lost.
The conditional guarantee covers changes through LXD's instance and profile APIs
that are fenced by the instance ETag. Profile data is included at check time, but
profiles can change before the server reloads them for the update. LXD's internal
writers can bypass the update lock and are outside this guarantee: for example,
a concurrent DevLXD change to `volatile.last_state.ready` can be reverted by the
library's write. See [LXD issue #18833](https://github.com/canonical/lxd/issues/18833),
the [DevLXD handler](https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/devlxd.go#L114-L142),
the [instance PATCH check](https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/instance_patch.go#L81-L108),
and [VolatileSet](https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/instance/drivers/driver_common.go#L333-L367).
Memory and NIC configuration are read back after a write.
HTTPS requires a certificate valid for the configured remote authority; a remote
whose certificate only matches a different DNS name is refused by TLS verification.

The LXD instance write uses the ETag from the read. Conflicts are reported
without retrying. Consumers may serialize per container as defence in depth.
Continue to serialize
lifecycle operations. A `failed` result can also mean a preflight
read failed before any write.

LXD's state API can substitute system MemTotal for an unreadable limit, while
its resources total can include kernel-reserved memory. An enforced set must
therefore match the post-write state, differ from the pre-write state, and be
below the hosting member's resources total. An unchanged value is ambiguous,
including when the requested limit was already in force. If host memory changes
between observations, the fallback can itself change; callers should avoid
concurrent host memory reconfiguration while applying limits. The state API can
also change from a readable limit to its fallback if a later cgroup read fails;
the before-and-after comparison cannot distinguish that case from a real change.

Use `parseSettings`, `parseApplyRequest`, and `parseApplyResult` at the
data boundary. Each returns either an error or a detached, frozen value;
drivers and apply operations must act on that returned value. Extension
values are finite JSON scalars, and extension requests and outcomes live
in their respective `extensions` maps. Coverage and outcome lookup accept
only values returned by the relevant parser.

The parsers accept records with `Object.prototype` or a null prototype and
read only enumerable own data properties. They reject enumerable accessors and the
exotic types detectable by Node. Any other native object is read only for
the enumerable data it exposes.
