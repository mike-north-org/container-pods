# container-pods

Provision and run development workspaces ("pods") on nodes.

A **pod** is a development workspace and the unit this library manages. A
pod lives somewhere: in a **container** (for example an LXD container), or
as a plain folder on a bare host such as macOS, where the only control is
the prioritization the operating system allows.

container-pods is mechanism and observation only. It prepares nodes, drives
the place a pod lives, applies limits and prioritization settings it is
given, and reports capacity, use and health. It makes no decisions and has
no policy defaults: the program that embeds it decides what to run where,
and how much of the machine each pod may use.

> **Status:** early. The public API is not stable yet.

## Install

```sh
npm install container-pods
```

Requires Node.js 22.14 or later.

## Running commands

The library runs buffered node commands through an `Exec` function, so a host
process can supply its own (to add logging, run over SSH, or record calls
in tests). `createLocalExec()` runs commands as local child processes.

```ts
import { createLocalExec } from 'container-pods';

const exec = createLocalExec();
const result = await exec({ command: 'lxc', args: ['list', '--format', 'json'] });
if (result.exitCode !== 0) throw new Error(result.stderr);
```

A non-zero exit status resolves the promise; it rejects only when the
command cannot be started, the request is invalid, or it is aborted.

`Exec` takes no timeouts of its own: pass an `AbortSignal` (for example
`AbortSignal.timeout(ms)`). Two behaviours follow Node's own `spawn`
rather than any choice of this library: an abort sends `SIGTERM` unless
you pass `killSignal`, and a request without `env` inherits the host
process's whole environment. Pass `env` to control exactly what a command
sees.

## Launch-only processes

`container-pods/process` launches a systemd transient service through the
caller's `Exec`. The caller supplies the unit name, execution user, program,
and any settings. Invalid or unsupported settings are refused before launch.
CPU weight must be 1–10000, memory must be positive, and nice must be -20–19.
Pass settings returned by `parseSettings`.

The node needs cgroup v2, systemd 254 or later, and the fixed paths `/bin/sh`,
`/usr/bin/systemd-notify`, and `/usr/bin/env`. The service
verifies each requested value in its own process before running the program;
a mismatch or unreadable value prevents the program from running. A memory limit rounded to a
page boundary fails verification. The verifier sends readiness with a status naming
its invocation. Settings are `enforced` only when a read after launch finds both
the captured invocation ID and the exact verifier status for that ID. Otherwise
they are `configured-only`; for example, the payload may have changed the status
before the read, or an execution condition may have skipped the verifier.
The node's systemd configuration is trusted, like the LXD daemon's. Drop-ins,
including name-prefix and `service.d` drop-ins, can add dependencies such as
`Conflicts=`; choose a unit-name prefix that no drop-in targets.
Control characters, ill-formed Unicode and trailing backslashes in launch data are refused, as is
leading or trailing whitespace in the working directory. Environment keys must
be portable names, and the executable cannot contain `=`. Oversized escaped command lines are refused. Environment entries
are passed in the unit command line after readiness, rather than in its
Environment. Arguments and environment values are visible to node administrators
and can appear in unit status, D-Bus and logs.

The verifier acknowledgement confirms settings were verified and readiness was sent. A drop-in that changes the service type can make launch return before verification, so the report is configured-only. Payload
execution can still fail afterwards; observation may report an exit such as 127,
or unknown if the unit has already been collected.

Observation
reports a running or exited state only for a matching invocation ID; missing
or ambiguous information is unknown. Collected units become unknown. Exit
`code` is the CLD discriminator and `exitStatus` is an exit code or signal;
systemd's `Result` describes the service as a whole. The service is detached from the launch
client. Serialize other lifecycle changes to the same unit during launch:
systemd-run reads the invocation ID after starting the unit, so replacement
can race that read. The library has no operation to stop, signal, restart or reconfigure
it; graceful stop and process-level control are tracked in issue #8.

## Node readers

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

## Node runtime

`createNodeRuntime` observes a caller-supplied collector connection. The
connector receives the request bytes and an `AbortSignal` and
returns an async iterable of bytes with a `close()` method. It is responsible
for transmitting the request and releasing its transport when closed. The
caller supplies the capacity and an abortable reconnect delay; the
runtime does not open sockets or choose a schedule.
Capacity independently bounds queued reports and pending reads. Further reads
reject with `RuntimeCapacityError`.
What the runtime retains after a call returns or across an await is bounded by
configured capacities. Transient work within a synchronous call is excluded.
A transport chunk supplied by the caller may
remain referenced until decoded, as normal streaming backpressure, and is then
released. A waiting admitted reader receives a report
before it is queued or an overflow drop is counted. Iterator return and throw
end that iterator and settle its pending reads immediately.

Async iteration receives reports with the collector subject, timeline, sequence,
replay status, completeness and readings. Raw values are decimal strings;
missing values are null. Report time is the checkpoint wall anchor advanced by
the elapsed boot milliseconds carried by ticks.
Queued report identities (timeline, subject, sequence) are unique across
reconnections, including returns to an earlier collector. The current timeline's
frontier also suppresses replay. Delivery across time is not exactly once;
consumers must deduplicate delivered reports using their provenance. Overflow
evicts the oldest queued report and increments `health().drops`.
`health().events` holds recent timeline changes, gap ranges, and terminal
reasons even when no sample is produced. The history is bounded by capacity;
`health().eventDrops` counts events evicted from it.
`health()` reports observed
connection state, `lastError` as a bounded name/message string summary, and the number of reports dropped when the
queue was full. Node reachability is unknown; the runtime does not perform a
reachability probe. Lifecycle and settings operations remain with the caller's driver.
`stop()` aborts the
connection and delay and ends pending reads. The
connector and delay must cooperate with the supplied signal for stop to finish.
Each connection and delay receives a separate signal and a registration function
for one asynchronous cancellation action. The runtime awaits that action and
records failures in health. Signal listeners must be removed when their work
settles and must not throw or return rejected promises; register asynchronous
cleanup instead.

The embedding process supplies the transport it already owns:

```ts
import { createNodeRuntime } from 'container-pods';

// connectCollector sends the supplied request and returns an async byte stream
// with close(); waitBeforeReconnect resolves when its signal is aborted.
const runtime = createNodeRuntime({
  connect: connectCollector,
  delay: waitBeforeReconnect,
  capacity: reportCapacity,
});

for await (const report of runtime) {
  console.log(report.subject, report.timeline, report.seq, report.values);
  break;
}
await runtime.stop();
```

The example's `connectCollector`, `waitBeforeReconnect`, and
`reportCapacity` are supplied by the embedding process. The connector and delay
must settle after abort; the runtime cannot force an arbitrary caller promise
to finish. Iterator reads reject with `RuntimeStoppedError` after stop. Reports can
be lost when the queue fills, so consult `health().drops` when consuming them.

## LXD driver

The concrete LXD driver accepts an optional `streamingExec` transport and
exposes `execStream(name, argv, settings, sink)` for noninteractive guest
commands. Both transports must preserve scoped requests and use the same node,
default remote and LXD client configuration. The sink receives byte chunks from
stdout and stderr; the transport awaits it and bounds buffering, preserving
order within each channel. Callbacks on different channels may overlap, and
their ordering is unspecified. Successful completion waits for output and
callbacks. Cancellation rejects with its reason and sink rejection with its
error, after pending callbacks settle. Either can leave guest effects; ending
the client does not establish that the guest command stopped. The caller owns
the transport, cancellation and recovery policy. Buffered `exec` also accepts
binary stdin. Both select noninteractive LXD execution; lifecycle execution
retains its terminal.

`createLxdDriver({ exec, project, canStart })` runs LXD operations through the supplied
`Exec` against the specified project on the client's default remote. The required `canStart(name)` fence is consulted before launch, start,
restart and resume; it may be asynchronous. Pass a function returning `true`
when no fence is needed. A refusal throws `StartRefusedError`. Callers must
serialize lifecycle operations for each name, including across a resume
state check and unfreeze request. Stop requires a timeout in seconds and does
not force; force operations are separate methods.

Lifecycle and removal calls accept `expectedInstanceId` in their options (alongside
`timeoutSeconds` for stop). A different or unreported identity raises
`PodReplacedError`, which carries the expected and actual identities. Both start
fences retain their name-only behavior and refuse before executor calls; opt in to
`startFenceIdentity` or `canStartIdentity` to receive `{ name, instanceId? }`,
which may require an observation before the fence. LXD checks identity before dispatch, but replacement can still
occur between the check and request, so callers must serialize lifecycle changes.
The driver addresses the daemon resolved by the caller's client configuration on
each request; identity guarantees assume that configuration remains stable while
operations are pending.

Resource samples omit zero CPU, memory, swap and disk counters because LXD may
use zero when accounting is unavailable; missing and sentinel values are also
unavailable. Stopped live counters are omitted. `pendingOperations(name, options)`
checks exact instance and child snapshot or backup references in active operations.
Absolute references are accepted only at the caller-confirmed `resourceOrigin`;
they are never followed. Malformed observations and read failures throw
`LxdOperationObservationError`. A false result is a point-in-time observation,
not a fence against later operations. Capabilities describe controls
the driver can configure, not whether a particular node can enforce them.
Export writes an instance-only node-local archive through a staging directory;
import takes a caller-selected storage pool.
Archive publication stages in the destination's own directory so replacement
uses a same-filesystem rename. IPv4 pinning takes
the NIC device name from the caller, and inventory reports IPv4 by device.
`get(name)` returns undefined for an absent exact instance and throws
`LxdWrongInstanceTypeError` for another instance type; `requireInstance(name)`
throws `LxdInstanceNotFoundError` on absence. Invalid or ambiguous inventory
raises `LxdInventoryError`. Absence is a point-in-time observation subject to
the caller's LXD permissions. `ipv4ByInterface` reports IPv4 addresses and
scopes in source order for each observed guest interface, including interfaces
without a device mapping and empty address lists. It is absent when network
state is unavailable. Address selection and reachability remain caller choices;
`ipv4ByDevice` continues to contain only mapped global addresses.

### Ordered guest updates

`updateGuest(driver, name, options)` takes a concrete `LxdDriver`, the exact
`expectedInstanceId` from inventory, and an ordered list of `GuestUpdateStep`
values. It snapshots and validates the plan, checks for a running container on
the driver's project and daemon, and probes the guest before dispatching changes.
The guest needs Python 3.9 or later with Linux directory-relative operations and
`flock`. Plans with systemd actions also need a reachable guest system manager.
The updater rechecks the exact instance before each dispatch. Callers must
serialize lifecycle changes, configuration writes, and outer updates for that
instance across the whole operation. The lookup is a point-in-time observation.
The client's remote configuration must not change while an update runs.

```ts
import { updateGuest } from 'container-pods';

const update = await updateGuest(driver, name, {
  expectedInstanceId,
  signal,
  steps: [
    {
      kind: 'locked',
      path: '/run/example-update.lock',
      waitSeconds: 2,
      createMode: 0o600,
      steps: [
        {
          kind: 'install-file',
          path: '/etc/example.conf',
          bytes: new TextEncoder().encode('enabled=true\n'),
          mode: 0o644,
          uid: 0,
          gid: 0,
          expected: { absent: true },
        },
      ],
    },
  ],
});
```

- `install-file` publishes exact bytes, mode, and numeric ownership by atomic
  same-filesystem rename. It can require absence or compare expected bytes before
  replacement. A mismatch leaves the destination unchanged. Matching contents,
  mode, and ownership return `already-satisfied` after any precondition succeeds.
  Publication works on regular files under existing, root-owned parents without
  group or other write access. Paths are absolute, with symlinks refused in
  the parents and destination. Atomic visibility covers one file. Callers own
  cross-file rollback and power-loss recovery.
- `run` takes literal `argv`, an absolute `cwd`, and `as` with numeric `uid`,
  `gid`, and `supplementaryGroups`. Optional `env` overrides the guest exec
  environment directly. Supply `stdin` as bytes. `output: 'buffered'` returns
  an `ExecResult` with text and original bytes after acknowledgement.
  `output: 'stream'` requires a configured `streamingExec` and `onOutput`.
  The awaited sink receives `{ step, channel, bytes }` before exit, in order
  within a channel. A sink rejection ends observation and can leave guest effects.
- `locked` holds one exclusive guest `flock` across its file and run steps,
  including comparisons and synchronous commands. `waitSeconds: 0` tries once.
  The root-owned, regular, singly linked lock inode stays in place. `createMode`
  applies on creation, and group or other write permissions are refused. Every
  writer of protected state must cooperate on that inode. Keep it out of any
  replacement plan and finish work under the lock before returning from a
  command. A child receives no lock descriptor and must avoid waiting for
  another holder of that lock. The guest supervisor holds the lock through
  foreground payload completion if the client disconnects.
- `systemd` takes `daemon-reload` or one of `enable`, `disable`, `start`, `stop`,
  and `restart` with a literal unit name including its suffix. These actions run
  outside lock batches. Enable and disable use system scope with reload and
  activation left to explicit steps. Observed matching state can skip enable,
  disable, start, or stop. Reload and restart report command completion. A
  successful start job leaves application readiness to a caller probe.
  [systemctl reference](https://manpages.ubuntu.com/manpages/noble/man1/systemctl.1.html)

`GuestUpdateResult` reports `refused` with preflight blockers, `completed` when
the plan succeeds, `partial` after a known failure or stop, or `indeterminate`
when the guest's effects or lock release are unconfirmed. Outcomes use zero-based
step paths such as `[2, 0]` for the first child of a lock batch at index 2.
Lock contention or setup failure uses the batch's own path. A confirmed failure
skips later steps. `changed-with-cleanup-failure` confirms file publication and
reports the staging cleanup error that stopped the plan. A lost reply preserves
acknowledged outcomes. Unconfirmed
children of a dispatched batch can have run, while later undispatched phases
are skipped. Cancellation before the first write rejects with the signal's
reason. After dispatch the result reports the evidence received. The caller
must establish that the previous update is quiescent before acting on an
indeterminate result. Ending the client leaves remote termination unverified.

## Bare macOS and Linux drivers

Before using a bare node, call `inspectBareNode({ exec, python, root })` with
the interpreter and root you intend to use. It reports the operating system,
Python version, root properties and support for exclusive directory rename.
Ownership is reported with the owner and effective user IDs as an observation;
the driver does not require them to match. The inspection does not choose or
install anything. The inspection creates an empty image under the root and uses
the driver to create and remove a throwaway pod named `inspect-` followed by a
UUID, then removes the image. The driver creates its usual lock, stage, and pod
entries under the root. The caller must have exclusive use of the root during
inspection; concurrent changes are outside its scope. A failure or interruption
may leave entries behind. If the interpreter cannot run, root and readiness
observations are unknown. An older interpreter can report root facts, but the
lifecycle remains unchecked.

For the interpreter, `missing` means neither POSIX `test -e` nor `test -L`
sees an entry as the executing user. This includes lookup failures, such as an
unsearchable parent, denied attribute access, or a name that is too long.
`unsupported` means a visible entry cannot serve as the interpreter, including
execution failures, invalid output, and an insufficient version. Execution
failures include the observed diagnostic and exit status or signal.

Python 3.12 or newer is required. On macOS, install it from
[python.org](https://www.python.org/downloads/), using
[Homebrew](https://brew.sh/) (`brew install python`), or using
[uv](https://docs.astral.sh/uv/) (`uv python install 3.12`). The Python
provided with macOS command-line tools may be too old. On Linux, use a
distribution package providing Python 3.12 or newer (for example Ubuntu
24.04's `python3` package); on supported Ubuntu releases the
[deadsnakes PPA](https://launchpad.net/~deadsnakes/+archive/ubuntu/ppa) offers
additional versions. Alternatively, use `uv python install 3.12`. Supply the
chosen interpreter's path explicitly to the inspection and driver.

`createBareMacosDriver({ exec, python, root, startFence })` and
`createBareLinuxDriver({ exec, python, root, startFence })` manage directories on
the node. Use an existing, dedicated absolute `root` and an absolute image
directory. The driver copies image data, modes and modification times into
`<root>/<name>/workspace`, preserving symlinks as links. ACLs, extended attributes
and file flags are excluded. Admission state, settings and
metadata live beside the workspace in `<root>/<name>/state.json`.
New bare pods receive an identity stored with their state; import publishes a
new identity, while existing state without an identity remains without one.

A bare pod provides **no isolation or resource limits**. Commands run with
the host user's normal access and the workspace as their working directory.
Start opens admission through the fence. Stop and force-stop close admission
without signalling or waiting for existing processes. Restart closes admission
before attempting the fenced start, leaving admission closed if the fence
refuses. Pause and resume are unsupported. A per-pod lock on the node orders
lifecycle operations, state writes, archives and guest admission across driver
instances. Admission holds the lock through guest exec. Existing guests can
continue after stop. Each helper owns the lock for its mutation. Restart and
import carry the same ownership token across the caller's fence decision. A
lock still occupied after three seconds of contention or an uncertain reply
raises `BareLockError` with its path. A crashed holder can leave the lock
behind. Remove that lock only after confirming the holder and any in-flight
node command are gone.

The filesystem boundary covers inputs supplied to the library, including pod
names, paths, archive contents and argv. A concurrent process running as the
same host user already has that user's access. Races with changes that process
makes to the filesystem layout are outside the threat model. Keep managed
paths free of mounts. The launcher has its own environment. It reads the guest
environment and a per-call nonce from a private stdin frame and passes the
remaining stdin bytes through to the guest. Omit the guest environment to use
the minimal node environment. The guest writes stdout and stderr directly to
the executor. After observing termination, the supervisor writes a
nonce-tagged line to stderr that the driver removes, preserving output on
either side of that line. Bare drivers require a byte-capable executor such as
`createLocalExec`; results include `stdoutBytes` and `stderrBytes` alongside the
UTF-8 strings. If byte capture is unavailable, `BareExecutorError` carries the
received text, including the admission trailer. The guest may already have run.

Both drivers store exact absolute `nice` values from −20 to 19. macOS also
supports the boolean `extensions.darwinBackground` setting
(`bareMacosBackground`). The launcher sets and verifies the guest process's
own internal Darwin background mark for `true`, or clears and verifies it for
`false`. An externally imposed mark can still keep a guest backgrounded.
The OS describes effects on scheduling, I/O throttling and efficiency-core
placement on Apple Silicon. Effective policy also depends on other kernel
inputs. An unapplied setting prevents guest exec and raises `BareSettingError`.
A missing termination trailer raises `BareAdmissionError` with the output
received. If the child recorded an exec attempt and died by signal, output
establishes that the guest ran. A silent signal can arrive on either side of
exec and also raises `BareAdmissionError`.
See [taskpolicy(8)](https://keith.github.io/xcode-man-pages/taskpolicy.8.html)
and [XNU task policy](https://github.com/apple-oss-distributions/xnu/blob/main/osfmk/kern/task_policy.c).

Create, launch and import stage in a named sibling directory under `root`.
They publish via [macOS exclusive rename](https://keith.github.io/xcode-man-pages/rename.2.html)
or [Linux no-replace rename](https://man7.org/linux/man-pages/man2/rename.2.html).
The operation refuses if the destination exists or exclusive rename is
unavailable. Export stages beside the absolute archive path and publishes via
same-filesystem rename. The node records each reserved stage in a journal
and verifies its name, type and ownership before recovery. An invalid
journal raises `BareJournalError` with its path. Acknowledged publication
succeeds even when stage cleanup fails. The next locked operation retries
that cleanup. A confirmed export failure before publication leaves the old
archive intact. A lost publication reply leaves the outcome unknown.

Plain tar archives contain saved state and all workspace regular files, directories
and symlinks as links, with permission bits and mtimes. Export writes POSIX PAX
records with only `path`, `linkpath`, `size`, and `mtime` keys. Names and link
targets are UTF-8 in both plain headers and PAX records.
Times are POSIX decimal seconds, exported with nine fractional digits. Export
uses zero numeric ownership and empty owner names. Import accepts plain tar
headers with optional per-member PAX metadata using only those keys.
It restores ordinary permissions and creates symlinks after writing file data, so even links pointing
outside the workspace are preserved without writing through them. ACLs, xattrs
and filesystem flags are excluded. Sockets, FIFOs and devices are refused before
publication. Import requires complete member records and a two-block tar
terminator.
Keep the workspace stable during export. Admission can stay open and existing
guest processes can still write. Import takes the configured `root` as storage
and consults the fence before publishing running admission.

The only node-side runtime requirement beyond the POSIX base system is Python
3.12 or later, with the standard library. Pass its absolute path as `python`.
Every management invocation uses `-I -S -B` and a fixed minimal environment.
An older interpreter raises `BarePythonVersionError` with the path and detected
version before a write. See the [Python command-line options](https://docs.python.org/3/using/cmdline.html).

Python manages state, locks, staging and cleanup, and samples allocated workspace
blocks without following symlinks. It writes plain tar and applies the `data`
filter to archive data on extraction. See [tarfile extraction filters](https://docs.python.org/3/library/tarfile.html#extraction-filters).

Guest admission sets and reads back absolute nice with `os.setpriority` and
`os.getpriority`, and hands off with `os.execve`. Native exclusive rename and the
macOS background mark use `ctypes` with the host's libc. See
[`os.setpriority`](https://docs.python.org/3/library/os.html#os.setpriority),
[`renameat2(2)`](https://man7.org/linux/man-pages/man2/rename.2.html),
[`renamex_np(2)`](https://keith.github.io/xcode-man-pages/rename.2.html),
[`setpriority(2)`](https://keith.github.io/xcode-man-pages/getpriority.2.html),
and [XNU's `PRIO_DARWIN_PROCESS` handling](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/kern/kern_resource.c).

## Conformance suite

`container-pods/conformance` exports `podDriverConformance`, an array of
runner-independent cases using Node assertions. Supply each case a fresh name,
driver, image and timeout, and a scenario preparation hook where needed. Cases
marked `fabricated` require observations a real backend cannot produce on
demand; skip those when testing a live provider. Declare optional backend features
and use `conformanceSkipReason` to explain unsupported cases.

Declare `pause` for C6 and C22, and `fenced-restart-resume` for C29 if both
restart and resume refuse a denied fence before issuing any command. Declare
`archive-failure-injection` for C26 with an `archiveFailure` fixture, and
`unsupported-apply-observation` for C28 with an `unsupportedApply` write
counter. These two cases run on bare hosts. The other fabricated cases
require injection of malformed inventory, unknown state, pending operation
or graceful-stop failure observations.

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

## Local LXD bootstrap

`bootstrapLxd(options)` uses a caller-supplied root `Exec` on a Linux host to
check snapd, install the LXD snap on the requested channel, wait for readiness,
and compare the requested single-member preseed with local daemon state. The
caller supplies the channel, preseed and readiness timeout; bootstrap does not
choose networking, storage, firewall rules or guest workloads. The preseed must
declare a storage pool. Supported server configuration in the preseed is
limited to nonempty `user.*` values, which can be verified on read-back.

The target host needs Node.js 22 or newer, `flock`, `curl`, and a working snapd,
or an apt installation when explicitly selected. The root executor must run
on that host with the required authority. A host-local lock serializes
cooperating bootstrap calls. The caller must also exclude other administrators
and local or remote daemon writers throughout initialization; preseed itself
does not offer an atomic empty-database condition.

The result reports every step in order. `changed` and `already-satisfied`
carry read-back evidence; `conflict`, `failed` and `unverified` include a
reason and whether the step may have changed the host. A lost worker response
can leave multiple stages uncertain. Bootstrap does not replay uncertain writes
or clean up. A later invocation makes new observations. Initialization is
refused when the daemon's pristine state cannot be established. Baselines cover
the 5.21 and 6.10 series; a different series or a changed observed shape is
refused. Patch versions within a supported series are accepted.
An `initialize` conflict with reason `existing-state` includes
`evidence.kind = 'pristine-mismatch'` and a `differences` list. Each entry
names a JSON Pointer path and the observed and expected shapes (`missing`,
`null`, `array`, or a JavaScript primitive type). Equal shapes at a listed
path mean the values differ. Host values are not included; paths can contain
resource or configuration names. An occupied unmanaged network is reported
separately at `/requested/networks`.

An optional local account and its existing socket-access group authorize a
membership append. That group can grant root-equivalent control over the host.
If a fresh session executor for that account is supplied, bootstrap checks its
effective credentials and access to the local daemon. Otherwise access
verification is reported as skipped and the caller controls the new login.

## Container templates

LXD `launch` and stopped `create` accept optional initial `config` and an
AbortSignal. Configuration is sent with creation, so an instance created even
when the reply is lost has those entries, subject to LXD accepting the request.
Only keys in LXD's `user.` namespace are accepted, and values must be nonempty:
LXD stores these entries verbatim at creation. Keys and values must not contain NUL.
The library's supported settings can be applied through `apply`; other LXD settings
are outside this API. Config strings must be well-formed Unicode. A failed dispatched command raises
`LxdCreateIndeterminateError`: creation may have succeeded. The caller chooses
markers, recovery, retries and cleanup. The executor must provide non-terminal
stdin for these commands and keep stdin out of request diagnostics. Config values are omitted from errors. Recovery reads
are point-in-time observations, and a mismatched marker does not establish
ownership. Callers relying on a marker must ensure later writers preserve it.
`launchTemplate` accepts `{ create: options }` for the stopped creation step;
structural drivers must provide `createWithOptions` to accept those options.
Cancellation before dispatch prevents creation; later steps retain their
existing behavior.

Templates use an LXD image booted by its own init. There is no local workspace,
OCI image metadata or image user, or attaching editor. Consequently, implicit
workspace mounts, OCI metadata labels and image user defaults, Docker's default
command override, and UID or GID synchronization with a local user do not apply.
The absent remote user is root. `updateRemoteUserUID` has no effect because
there is no local user to synchronize with.

`parseTemplate` accepts devcontainer JSONC with `image`, `containerEnv`, bind
`mounts`, `remoteUser`, `remoteEnv`, `userEnvProbe`, `forwardPorts`, the
`onCreateCommand`, `updateContentCommand`, `postCreateCommand`,
`postStartCommand`, and `postAttachCommand` lifecycle stages, and
`customizations.container-pods.settings`.
Bind mounts accept standard strings or objects with `type: "bind"`, absolute node
`source` and guest `target` paths, and an optional boolean `readonly`. Environment values must
be nonempty; null remote environment values are refused because unsetting an
inherited variable is not supported.

Lifecycle commands run as `remoteUser`, defaulting to root. The guest must be
able to resolve that account and initialize its supplementary groups. Hook
execution requires GNU coreutils 8.28 or newer (`/usr/bin/env` with `--chdir`),
`/usr/bin/setpriv`, `/usr/bin/cat`,
`/bin/sh`, and `/bin/true` in the guest. The environment probe uses
the selected user's shell, `/bin/cat` and, as a fallback, `/usr/bin/printenv`;
`/usr/bin/hostname` is used if the guest environment has no hostname.
GNU `env` uses `execvp`, which may run an executable text file without a shebang
through `/bin/sh`; a container runtime using direct exec would reject it. An
array command whose executable contains `=` is refused because `env` would
interpret it as an assignment.
`containerEnv` applies to the whole container, including root setup processes;
probed environment and `remoteEnv` are applied only after switching users.
GNU introduced `--chdir` in [coreutils 8.28](https://www.mail-archive.com/coreutils-announce@gnu.org/msg00076.html);
the default Ubuntu 24.04 CI image provides [coreutils 9.4](https://packages.ubuntu.com/noble/coreutils).
Hook environment values layer the container environment, the user's shell probe,
and `remoteEnv`, in that order. `userEnvProbe` accepts `none`,
`interactiveShell`, `loginShell`, and `loginInteractiveShell`; the default is
`loginInteractiveShell`. A failed user lookup or probe stops the launch before
any hook runs.

The parser refuses `build`, `dockerFile`, `dockerComposeFile`, `features`,
`overrideFeatureInstallOrder`, `service`, `runServices`, `workspaceMount`,
`workspaceFolder`, `initializeCommand`, `runArgs`, `containerUser`,
`overrideCommand`, `appPort`, `privileged`, `capAdd`, `securityOpt`, `init`,
and `hostRequirements`, as well as unknown top-level keys and substitutions in
supported values. It reports `name`, `shutdownAction`,
`portsAttributes`, `otherPortsAttributes`, `waitFor`, `secrets`, and `$schema`
in `ignoredKeys`. Other consumers' customizations are reported there as
`customizations`, including when container-pods settings are also present.
`portsAttributes` and `otherPortsAttributes` only guide an editor's automatic
forwarding, labels and prompts; they do not change declared forwarded ports.

`launchTemplate(driver, template, name)` creates a stopped instance, adds
mounts, proxy devices and environment, applies settings, then starts through
the driver's fence and executes lifecycle stages in order. Nothing runs in the
instance before configuration. Proxy devices become active during start, so
early guest boot code can run before their ports are bound. Failed, unsupported, conflict or missing apply outcomes stop before
start. A configured-only outcome continues: on a stopped instance settings are
stored but not yet observed in effect. Strings run through `/bin/sh -c`; argv
commands pass through a shell `exec`. Named commands within a stage run in parallel; failures
stop later stages, while interruptions are recorded and execution continues.
The result records attempted steps, named hook
exits and the apply result. A failure leaves the instance for the caller.
Hooks run in the remote user's home directory; `workspaceFolder` is refused.
`postStartCommand` and `postAttachCommand` run once during this invocation;
ordinary driver starts do not replay them.

`forwardPorts` accepts TCP ports from 1 through 65535 as integers, or as strings
with a `localhost` or `127.0.0.1` host. Each uses the same port on node and
guest loopback; duplicates and other hosts are refused. If a port is busy, LXD
fails the instance start; the start step records the error and no hooks run.
`appPort` is refused because Docker publishes to the guest network address,
which a loopback proxy cannot reproduce; use `forwardPorts` instead.

### Converge a running template guest

`convergeTemplate(driver, template, name, options)` takes a concrete
`LxdDriver` and a parser-owned template. Supply `expectedInstanceId` from exact
inventory and `expectedImageFingerprint` as the full fingerprint you resolved
for `template.image`. The same project-scoped observation must identify a
running container with the expected instance ID and recorded base image. A
different image requires recreation. The fingerprint identifies the base image
used to create the instance. It says nothing about subsequent filesystem changes.

Convergence checks listed `containerEnv` values and the effective device
configuration of declared binds and forwarded ports. It matches each bind to a
unique effective disk at its guest target and each forwarded port to its launch
device name. The comparison includes inherited config.
Drift requires offline change. Missing or malformed evidence can block the run
as unverified. `configuredKeys` records matching declarations, without claiming
that a mount, connection or running process environment was tested. Unlisted
variables and devices are left alone.

After checking launch configuration and preparing any template execution account,
convergence applies declared settings with the conditional
`apply` path. `enforced` and `configured-only` outcomes let the guest plan
proceed. A conflict, unsupported setting, failed setting or incomplete result
stops guest execution. Acknowledged settings are included in `applyResult` even
if another setting or a guest step fails. A failed or missing settings outcome
is conservatively `indeterminate` because a write may have taken effect. The
signal is checked before starting settings and between phases. An in-progress
settings application uses `apply`'s own observation contract.

Supply `steps` in execution order, using the same file, lock, systemd and run
actions as `updateGuest`. A run can select explicit numeric credentials or
`as: 'template-user'`. Only template-user runs use `remoteUser`,
`userEnvProbe` and `remoteEnv`. Supply `templateExecution.userWhenOmitted` and
`templateExecution.probeWhenOmitted` when those declarations are omitted. Run
environment starts with the environment observed through guest exec. The selected
account supplies `HOME`, `USER`, `LOGNAME` and `SHELL`. Effective instance
environment settings, shell probe output, `remoteEnv` and the run's own `env`
then apply in that order. Every run supplies its own `cwd`, which is checked
under the requested credentials.
All template-user steps share one preflight snapshot of the account and
environment, including steps in locked batches. Use separate convergence calls
when a plan changes the account and later commands need the new identity.

A selected shell probe starts in the account's home and runs its startup files
before settings or explicit steps. Those files can affect the guest. The
caller's signal controls the probe's lifetime. Once a shell command is handed
to the executor, `shellProbe` records how many commands were dispatched and
whether a usable environment was obtained. A missing acknowledgement can leave
guest effects indeterminate. Streaming uses the same awaited `onOutput` sink
and step index paths as `updateGuest`.

```ts
import { convergeTemplate } from 'container-pods';

const result = await convergeTemplate(driver, template, name, {
  expectedInstanceId,
  expectedImageFingerprint,
  steps: [
    { kind: 'run', as: 'template-user', argv: ['/usr/bin/id'], cwd: '/', output: 'buffered' },
  ],
  templateExecution: { userWhenOmitted: 'worker', probeWhenOmitted: 'none' },
  signal,
});
```

A `refused` result has preflight blockers. Execution returns `completed`,
`partial` or `indeterminate` with step outcomes, including skipped actions.
Declared hook keys are reported in `lifecycleOnly`. `ignoredKeys` retains the
parser's ignored keys and includes `updateRemoteUserUID` when supplied. The
caller must serialize lifecycle and configuration
changes and concurrent outer updates. Identity is checked before each write
phase, and a check cannot fence an external replacement. Settings and guest
phases have no shared transaction. The caller owns retries, rollback,
quiescence after uncertainty, and runtime checks for the configured devices.

The caller retains the instance after the failure.

## Settings data

`driver.apply(name, request)` accepts a parsed request and applies each setting
independently, without rounding or rescaling. Each set or clear has an outcome:
`enforced` means observed in effect, `configured-only` means stored but not
observed in effect, `conflict` means the instance changed before the write,
`failed` reports a write error, and `unsupported` means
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
must be multiples of 4096 bytes on x86_64 and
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
the version is checked on the member hosting the instance.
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

## Development

The single-file [bare example](examples/bare.ts) uses `BARE_EXAMPLE_PYTHON`
for the absolute path to Python 3.12 or newer and `BARE_EXAMPLE_ROOT` for an
existing, dedicated directory owned by the caller. It creates and removes a
pod and an image inside an invocation-owned directory. The [LXD example](examples/lxd.ts)
requires `LXD_EXAMPLE_POOL` (existing pool), `LXD_EXAMPLE_IMAGE` (local image alias
or fingerprint), `LXD_EXAMPLE_SOCKET` (local daemon Unix socket), and
`LXD_EXAMPLE_HELPER` (`direct` or `sudo`; the latter requires passwordless
sudo). CPU weight may be reported as configured-only if the host cannot observe
live enforcement. The image must be a compatible container image in the local
daemon's `default` project. Import one into the selected socket with:

```sh
LXD_SOCKET="$LXD_EXAMPLE_SOCKET" lxc --force-local --project default image copy ubuntu-minimal:24.04 local: --alias container-pods-example
```

LXD may retain an optimized image volume in the selected pool and update image
last-use metadata. These are shared image state, outside the example's cleanup;
the example removes its instance and profile.

The Linux source readers expose observations without choosing a sampling or
classification policy. `observeProcStat` retains CPU-like rows, token positions,
and row issues; `parseProcStat` remains strict. `readNodeSources` reads CPU and
memory independently, preserving complete lines from failed reads and sampling
the supplied wall and monotonic clocks immediately after CPU receipt. Compare
monotonic timestamps only within the same clock domain. Memory can be malformed
without discarding CPU observations.

`readNode` and `readMacosNode` report `bootId` as a lowercase UUID, or omit it
and list `bootId` in `unknowns` when the source is unavailable or malformed.
Linux reads the kernel's [boot_id](https://www.kernel.org/doc/html/latest/admin-guide/sysctl/kernel.html#random);
macOS reads `kern.bootsessionuuid` with sysctl. The identity describes the
executor's view, which can be virtualized.

`parseProcPidStat` includes user and system ticks and, when present, signed RSS
pages. Conversion to time or bytes requires caller-supplied system information.
`readContainerEvidence` reports sentinel, systemd, selected process environment,
PID 1 cgroup, and selected mount namespace evidence in the executor's view. It
filters environment entries on the executor before transport; the executor needs
Perl for that probe. Unreadable sources remain distinguishable from empty ones.
The caller selects process IDs and interprets the evidence.

Everything under `src/` is library source and is included in the package build.
Keep tests and fixtures under `test/`.

On macOS, the archive publisher unit test requires GNU `mv` available as
`gmv`; on Linux it uses `mv`.

```sh
npm ci
npm run check      # typecheck, lint, format check, unit tests
npm run build
npm run test:lxd   # needs a local LXD daemon and the lxc client
BARE_TEST_PYTHON=/absolute/path/to/python3 npm run test:bare-macos
BARE_TEST_PYTHON=/absolute/path/to/python3 npm run test:bare-linux
```

The LXD tests create and delete instances, projects, pools, networks and
profiles. Run them only against an exclusive, disposable LXD daemon, such
as a CI runner or a throwaway VM, never one that holds other work.

CI runs the unit tests on Node 22.14.0 (the oldest supported), 22, 24
and 26, and the LXD tests on GitHub-hosted Ubuntu runners against the
LXD LTS and latest stable channels. Bare integration runs on macOS and Ubuntu
in separate jobs. Run the bare tests as a user without permission to lower its
nice value, with the ability to raise it and, on macOS, set Darwin task policy.

## Releasing

See [the release checklist](docs/releasing.md) for versioning and verification.

Publishing a GitHub release tagged `vX.Y.Z` publishes that version to npm
from `.github/workflows/release.yml` using npm trusted publishing (no
stored token). The job runs in the `npm` environment, so required
reviewers on that environment approve each publish. A tag with a
prerelease part, such as `v0.1.0-alpha.1`, is published under the
`next` dist-tag; others go to `latest`.

## License

MIT
