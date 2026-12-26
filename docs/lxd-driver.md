## LXD driver

In scoped mode, `forceRemove` stops a running instance before deleting it. If a later deletion
or observation fails, it throws `LxdForceRemovePartialError`, whose
`instanceName` identifies the stopped instance and whose `cause` is the
underlying error. The driver does not restart the instance.

Guest `exec` and `execStream` default to `--force-noninteractive`; pass
`forceNoninteractive: false` to omit that flag for a call.

To avoid client configuration discovery, provide `connection` alongside the
project: set `remote` to the lxc alias and `endpoint` to either a Unix socket
path or an HTTPS URL and client certificate, key, and server certificate paths
on the exec node. Conditional HTTP writes verify that the alias and endpoint
identify the same daemon and principal before writing.
With an explicit connection, create and launch resolve bare aliases,
fingerprints, and fingerprint prefixes on the verified endpoint and send the
exact resolved fingerprint to that daemon's instance API. Launch requires
`instance_create_start` so the daemon creates and starts the instance in one
operation. The driver waits in bounded requests until that operation finishes
or the caller aborts. Without an overall bound, observation can wait forever.
Set the scoped driver's `operationTimeoutMs` to a positive finite number to
bound each daemon operation wait and mutating CLI step in milliseconds. This is
a per-step bound, including image downloads and archive transfers; choose a
duration that allows those transfers to complete. Expiry after dispatch means
the outcome is indeterminate; the daemon operation is neither cancelled nor
retried. Once a step expires, the call sends no further daemon requests.
`LxdOperationDeadlineError` reports `not-applied` before any mutation dispatch,
otherwise `indeterminate`. Its `partial` field contains preparation outcomes or
settings established before expiry when available. A creation signal can end
observation sooner. Stop's `timeoutSeconds`
remains the daemon's own stop timeout. An absent image raises
`LxdImageNotFoundError` before creation is dispatched. Explicitly qualified
references such as `images:alpine` retain their named source through the CLI
and fall outside this exact-image guarantee.

Guest commands, including streaming and interactive execution, are not bounded
by `operationTimeoutMs`. Buffered and streaming execution accept a caller-supplied
abort signal; executor cancellation semantics determine when the client settles.
Interactive execution has no signal option in this interface.

### Host tools

Remote discovery uses `printenv`, `env`, `lxc`, `which`, `readlink -f`, `test`, and (for HTTPS) `cat`. Conditional HTTP uses `curl` 7.76.0 or later with `--fail-with-body`. Live CPU enforcement uses `sh`, `curl` with Unix-socket support, POSIX `awk`, util-linux `nsenter`, and host cgroup write access. Export uses `sh`, `mktemp`, `rm`, and `mv` supporting `-fT`. These tools run where the supplied `Exec` runs.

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
binary stdin. Guest execution defaults to noninteractive; lifecycle execution
retains its terminal.

`createLxdDriver({ exec, project, canStart })` runs LXD operations through the supplied
`Exec` against the specified project on the explicit connection's remote, or
the client's default remote when no connection is supplied. The required
`canStart(name)` fence is consulted before launch, start, restart and resume
unless `canStartIdentity` is supplied; it may be asynchronous. Pass a function returning `true`
when no fence is needed. A refusal throws `StartRefusedError`. Callers must
serialize lifecycle operations for each name, including across a resume
state check and unfreeze request. Stop requires a timeout in seconds and does
not force; force operations are separate methods.

`start`, `stop`, `forceStop`, `pause`, `resume`, `restart`, `remove` and
`forceRemove` accept `expectedInstanceId` in their options (alongside
`timeoutSeconds` for stop). A different or unreported identity raises
`PodReplacedError`, which carries the expected and actual identities. `launch`
and `create` do not accept an expected identity. Opt in to `canStartIdentity`
to receive `{ name, instanceId? }`; it replaces the name-only `canStart`
callback when supplied and may require an observation before the fence.
LXD checks identity before dispatch, but replacement can still
occur between the check and request, so callers must serialize lifecycle changes.
The driver addresses the daemon resolved by the caller's client configuration on
each request; identity guarantees assume that configuration remains stable while
operations are pending.

Resource samples omit zero CPU, memory, swap and disk counters because LXD may
use zero when accounting is unavailable; missing and sentinel values are also
unavailable. CPU time is an exact `bigint`; memory, swap, and disk gauges are
numbers. Malformed CPU data is omitted without discarding other measurements.
Stopped live counters are omitted. `pendingOperations(name, options)`
checks exact instance and child snapshot or backup references in active operations.
Absolute references are accepted only at the caller-confirmed `resourceOrigin`;
they are never followed. Malformed rows are counted in `skipped`; null status
codes are inspected as potentially pending. A malformed list or read failure
throws `LxdOperationObservationError`. A false `pending` with skipped rows is
incomplete, and even a complete result is a point-in-time observation,
not a fence against later operations. Capabilities describe controls
the driver can configure, not whether a particular node can enforce them.
Export writes an instance-only node-local archive through a staging directory;
import takes a caller-selected storage pool. Without an explicit `connection`
or in ambient CLI mode, an import archive path cannot end in a colon; rename such
an archive before importing it.
Instance names `.` and `..` are refused because HTTP clients resolve them as
path segments. In scoped mode `setEnvironment` reads the instance and sends its
ETag, so another configuration, device or profile change in between raises
`LxdConflictError`; read again before deciding to repeat it. Older servers without
[conditional instance writes](settings.md) can miss such a change.
Archive publication stages in the destination's own directory so replacement
uses a same-filesystem rename. IPv4 pinning takes
the NIC device name from the caller, and inventory reports IPv4 by device.
In scoped mode, `get(name)` returns undefined for an absent exact instance and throws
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

declare const driver: Parameters<typeof updateGuest>[0];
declare const name: string;
declare const expectedInstanceId: string;
declare const signal: AbortSignal;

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
  `timeoutSeconds` optionally bounds execution and output drain in the guest.
  On expiry the supervisor kills the command's process group, reports the step
  indeterminate, and stops later steps. A process that left the group may still
  be running. `maxOutputBytes` optionally limits combined stdout and stderr for
  buffered output; the command continues and `outputTruncated` reports omitted
  bytes while preserving its exit evidence. Neither limit has a default.
  For a buffered phase where every run has an output limit, the updater also
  requests a transport capture bound. A supplied `Exec` must honor
  `maxCaptureBytes` and reject when that bound is exceeded. If any run in a
  batch omits its output limit, or the executor ignores the capture bound,
  host memory can grow without bound before the protocol is decoded.
  A run with a timeout starts in a separate session and process group and
  therefore does not inherit a controlling terminal.
- `locked` holds one exclusive guest `flock` across its file and run steps,
  including comparisons and synchronous commands. `waitSeconds: 0` tries once.
  The root-owned, regular, singly linked lock inode stays in place. `createMode`
  applies on creation, and group or other write permissions are refused. Every
  writer of protected state must cooperate on that inode. Keep it out of any
  replacement plan and finish work under the lock before returning from a
  command. A child receives no lock descriptor and must avoid waiting for
  another holder of that lock. The guest supervisor holds the lock through
  foreground payload completion if the client disconnects.
  Without a timeout, a command that never ends or leaves output pipes open can
  hold the lock indefinitely. To recover, identify and end the responsible guest
  processes, then verify that the lock is available and inspect their effects.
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
When a client fails after acknowledging a phase, `transportFailures` records
its phase, diagnostic and cause separately from the confirmed step outcomes;
the overall result is `indeterminate`.
Lock contention or setup failure uses the batch's own path. A confirmed failure
skips later steps. `changed-with-cleanup-failure` confirms file publication and
reports the staging cleanup error that stopped the plan. A lost reply preserves
acknowledged outcomes. Unconfirmed
children of a dispatched batch can have run, while later undispatched phases
are skipped. Cancellation before the first write rejects with the signal's
reason. After dispatch the result reports the evidence received. The caller
must establish that the previous update is quiescent before acting on an
indeterminate result. Ending the client leaves remote termination unverified.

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
The channel must be `track/risk` or `track/risk/branch`, with risk one of
`stable`, `candidate`, `beta`, or `edge`. Short channel names are refused;
the requested channel is compared exactly with snapd's tracking channel.

The target host needs Node.js 22 or newer, `flock`, `curl`, and a working snapd,
or an apt installation when explicitly selected. The root executor must run
on that host with the required authority. A host-local lock serializes
cooperating bootstrap calls. The caller must also exclude other administrators
and local or remote daemon writers throughout initialization; preseed itself
does not offer an atomic empty-database condition.

The lock is `/run/container-pods-lxd-bootstrap.lock`; root can hold it, as
can any process that already has access to its file. `flock` must support
`--nonblock`, `--close`, and `--conflict-exit-code`. The optional `lockWaitSeconds` bounds
waiting for the lock, with zero making one attempt; a slow executor can add
the duration of one attempt. The executor must report the command's own exit status.
The optional positive
`hostTimeoutSeconds` bounds worker commands after lock acquisition. Neither
limit has a default. On expiry a command's process group receives SIGTERM,
but the command may still run after the lock is free. Inspect its effects
before another run. `flock`, `node`, and other host commands are found via
the executor's `PATH`; that path must contain only directories root controls.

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

### Ambient CLI connection

Use `createLxdDriver({ connection: { kind: 'ambient-cli' }, exec, canStart })` when
the executor should use the same daemon and project as its ordinary `lxc`
commands. Omit `project` and `canStartIdentity`. Trust the executor, the client
binary, its configuration, aliases, and credentials. If you supply a streaming
executor, it must use the same client environment. The caller can supply an
executor that imposes a deadline on each command; terminating the client leaves
the daemon outcome potentially unknown. The scoped `operationTimeoutMs` option
is not accepted in ambient mode. Ambient commands take the
form a user types at the prompt, so the host's configured `lxc` aliases apply
to the same ordered arguments. Executors must pass argv literally. Any shell
layer must quote each argument individually. LXD splits alias keys on literal spaces
and matches their tokens against an ordered argv prefix beginning at the command
word. End a key before a whitespace-bearing token: for example, the assignment
`user.label=a b` is one argv token and cannot be matched by a key containing it.
Also avoid overlapping keys such as `start` and `start example`: LXD does not
guarantee which matching key takes precedence. The following ambient forms show
the argument order in these concrete examples.

Each `-c` and `--env` is followed by one assignment token. Guest command and
arguments after `--` are literal guest argv, including option-shaped arguments.

These calls use `example` as the instance name and show a 12-second timeout:

```text reference
lxc list --format=json
lxc list example --format=json
lxc start example
lxc restart example
lxc pause example
lxc stop example --timeout 12
lxc stop example --force
lxc delete example
lxc delete --force example
lxc launch images:alpine example
lxc init images:alpine example
lxc init images:alpine example -c user.label=value
lxc config show --expanded example
lxc config set example user.label=value
lxc config set example environment.LABEL=value
lxc config device list example
lxc config device get example eth0 ipv4.address
lxc config device add example tun unix-char source=/dev/net/tun path=/dev/net/tun
lxc config device add example disk disk source=/src path=/dst readonly=false
lxc config device add example proxy proxy listen=tcp:127.0.0.1:8080 connect=tcp:127.0.0.1:8080
lxc import /tmp/example.tar example --storage pool
lxc exec example --force-noninteractive -- true
lxc exec example --force-interactive -- sh
lxc exec example --force-noninteractive --cwd /work --env LABEL=value -- true
lxc export --instance-only NAME STAGING_PATH
```

The export staging path is generated alongside the requested destination; a
shell invokes the client and publishes the archive. The other examples use
caller-supplied names, images, paths, settings and ports. Creation repeats `-c`
for each setting; config writes put all assignments in one invocation and skip
empty updates. Environment keys acquire the `environment.` prefix. Disk readonly
reflects the requested boolean. Buffered and streamed exec default to the shown
noninteractive flag, which can be omitted; terminal exec uses the interactive
flag. Both optionally add cwd and repeated environment flags before `--`.

When `canStart` synchronously approves launch, start, or restart, the driver
dispatches the executor request in the same turn. A synchronous refusal does
not dispatch; an asynchronous decision gates dispatch until it resolves.

Caller-supplied operands beginning with `-` are refused.

Ambient lookups accept bare DNS-label names and check the returned inventory
for an exact match. `get` returns undefined on absence and throws
`LxdAmbientWrongInstanceTypeError` for an exact non-container match;
`requireInstance` throws that same wrong-type error and
`LxdAmbientInstanceNotFoundError` on absence. Both can throw
`LxdInventoryError` for invalid or ambiguous inventory. `list` can throw
`LxdInventoryError` for invalid inventory. Scoped `list` can additionally
throw `LxdWrongInstanceTypeError` while observing listed instances.

```ts
import { LxdAmbientInstanceNotFoundError, LxdAmbientWrongInstanceTypeError } from 'container-pods';
import type { LxdDriver } from 'container-pods';

declare const driver: LxdDriver;
try {
  await driver.requireInstance('example');
} catch (error) {
  if (error instanceof LxdAmbientInstanceNotFoundError) {
    // The instance was absent at observation time.
  } else if (error instanceof LxdAmbientWrongInstanceTypeError) {
    // The name belongs to another instance type.
  } else {
    throw error;
  }
}
```

For lifecycle calls in ambient mode, `launch`, `start`, and `restart` can
throw `StartRefusedError`; `resume` always throws `LxdAmbientUnsupportedError`.
`start`, `stop`, `forceStop`, `pause`, `restart`, `remove`, and `forceRemove`
throw that unsupported error when given an expected identity. CLI failures in
`create`, `createWithOptions`, and `launch` raise `LxdCreateIndeterminateError`.
Other mutation failures carry classified outcomes; CLI diagnostics are evidence
attached to those errors.
Invalid inputs can throw `TypeError`, and executor and fence errors propagate.

In scoped mode, `launch`, `start`, `restart`, and `resume` can throw
`StartRefusedError`. `start` can throw `LxdInstanceNotFoundError`,
`LxdWrongInstanceTypeError`, or `LxdInventoryError` during observation.
Identity checks on `start`, `stop`, `forceStop`, `pause`, `resume`, `restart`,
`remove`, and `forceRemove` can throw `PodReplacedError` or inventory errors;
identity-aware fences can also trigger lookup errors. Scoped `forceRemove` can
wrap a subsequent failure in `LxdForceRemovePartialError`. `create`,
`createWithOptions`, and `launch` can throw `LxdImageNotFoundError` when
resolving an image on an explicit connection. CLI failures, invalid inputs,
executor errors and fence errors can also propagate.

Construction and capability reporting do no I/O. A supported driver call runs
at most one `lxc` invocation. The client may make multiple protocol requests
within that invocation. Every invocation resolves its destination independently,
so changes to client configuration can send successive calls to different
daemons or projects. Inventory reflects what the client is permitted to see.

Ambient inventory omits `instanceId`. Name-based operations act on the instance
the client resolves at invocation time, and launch, start, and restart still
require the caller's name-based start fence. The client resolves images,
including `remote:image`, and applies initial configuration during creation.
Launch creates and starts in separate server phases. A failed start can leave
the created instance behind. Failed or interrupted commands can leave side
effects and report classified mutation outcomes with diagnostics. Reconcile those outcomes against
a destination you trust.

Ambient config and device writes use ordinary CLI concurrency semantics.
They give up library ETag protection and read-back enforcement checks.
`samples`, `pendingOperations`, `resume`, `pinIPv4`, `apply`, `prepare`,
`updateGuest`, and calls conditioned on an expected instance identity throw
`LxdAmbientUnsupportedError` before submitting an executor request.

# Mutation failures

See [failure outcomes](failure-outcomes.md) for dispatch classifications and recovery observations.

# Metadata

Creation configuration and `setMetadata` accept keys starting with `user.` followed
by at least one character, with no `=`, NUL or unpaired surrogates. Use `apply`
for supported resource settings and `setEnvironment` for guest environment variables.
