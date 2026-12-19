## LXD driver

### Host tools

On the machine running `Exec`, remote discovery uses `printenv`, `env`, `lxc`,
`which`, `readlink -f`, `test`, and (for HTTPS) `cat`. Conditional HTTP
requests use `curl` 7.76.0 or later with `--fail-with-body`. Live CPU weight
enforcement uses `sh`, `curl` with Unix-socket support, POSIX `awk`, util-linux
`nsenter`, and host cgroup write access. Export uses `sh`,
`mktemp`, `rm`, and `mv` supporting `-fT`.

`createLxdDriver({ exec, project, canStart })` runs LXD operations through the supplied
`Exec` against the specified project on the client's default remote. The required `canStart(name)` fence is consulted before launch, start,
restart and resume; it may be asynchronous. Pass a function returning `true`
when no fence is needed. A refusal throws `StartRefusedError`. Callers must
serialize lifecycle operations for each name, including across a resume
state check and unfreeze request. Stop requires a timeout in seconds and does
not force; force operations are separate methods.

Resource samples omit unavailable counters. Capabilities describe controls
the driver can configure, not whether a particular node can enforce them.
Export writes an instance-only node-local archive through a staging directory;
import takes a caller-selected storage pool.
Archive publication stages in the destination's own directory so replacement
uses a same-filesystem rename. IPv4 pinning takes
the NIC device name from the caller, and inventory reports IPv4 by device.

## Preparing an LXD node

`parseNodeProfile` snapshots the projects, storage pools, networks and LXD
profiles supplied by the caller. Pass its successful result to
`driver.prepare`. Every object it creates is reported, including the default
profile LXD implicitly creates with a project. Existing objects are never
modified. An item is `created` or `present` only after a read-back shows a ready
object of the requested kind, in the requested project, matching every listed
key; otherwise it reports a conflict or failure. Acknowledged creates whose
read-back differs or fails are reported as `created-mismatch` or
`created-unverified`, respectively; `conflict` applies only to existing objects.
Errors do not prevent later
items from being attempted. Callers must serialize preparation with other
changes to the same resources; reads and creates are separate requests.
Networks and profiles use the driver's project; projects and pools are global.
When a project feature would redirect a scoped resource to the default project,
preparation fails that item without writing. Preparation's result must not
misreport what exists: read-back establishes the result and `created-mismatch`
identifies rewritten keys. Pre-write refusal of known generated values is
best-effort and does not attempt to enumerate every LXD rewrite.
