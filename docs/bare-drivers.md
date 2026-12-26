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
Inventory exposes `instanceId` when available. Lifecycle and removal options
accept `expectedInstanceId`; a missing or different identity raises
`PodReplacedError`. Opt in to `startFenceIdentity` to receive the name and
available identity. See [LXD identity and serialization](lxd-driver.md).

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
lock still occupied after three seconds of contention raises `BareLockError`
with its path; management operations also report uncertain lock replies as
`BareLockError`. An uncertain reply during guest admission raises
`BareAdmissionError` with the lock error as its cause; the guest may have run.
A crashed holder can leave the lock
behind. Remove that lock only after confirming the holder and any in-flight
node command are gone.

Stopped describes admission, not process drainage. Ordinary removal refuses if
live processes are observed or drainage cannot be established; force removal
does not require a drained workspace. Without `expectedInstanceId`, force removal
also deletes a pod whose saved state is missing or invalid or whose workspace is
missing. It refuses such a directory if it holds anything the library does not create. Guest admission records the
PID, process group and start time; a matching PID and start time identifies the
recorded incarnation. Linux reads start time from `/proc/<pid>/stat` and scans
`/proc/<pid>/task/<tid>/status` and `cwd`. macOS reads start time with `ps` and
scans working directories with `lsof`. A failed scan or an unavailable recorded
identity leaves the observation undetermined. Working-directory scans cover processes owned by
the current user whose working directories the caller can inspect; other users'
processes and same-user processes denied by the kernel are outside that scope.
The observation counts denied cwd checks in `uninspectable`. Recorded guest
identities remain in scope even when they cannot be inspected. Observations
report `scope: 'current-user'`.
A scan is a snapshot, not process isolation:
processes can change working directories, and descendants that leave the
workspace are not necessarily attributable. PID reuse is checked against the
recorded start time. Force removal can delete a workspace under live processes.
Attribution covers ordinary processes and tools, not a same-user program
deliberately evading observation; such a program already has workspace write access.
Ordinary removal first moves the workspace to an unpredictable quarantine path
before observing processes. A process that already holds an open directory
handle can still enter through that handle after the move.
Import assigns a new pod identity and discards recorded process identities from
the archive; those identities describe the source node and incarnation.

The filesystem boundary covers inputs supplied to the library, including pod
names, paths, archive contents and argv. A concurrent process running as the
same host user already has that user's access. Races with changes that process
makes to the filesystem layout are outside the threat model. Keep managed
paths free of mounts. The launcher has its own environment. It reads the guest
environment and a per-call nonce from a private stdin frame and passes the
remaining stdin bytes through to the guest. Guest variables are
added to a minimal environment of `PATH=/usr/bin:/bin` and `LC_ALL=C`, and override it. The guest writes stdout and stderr directly to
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
journal raises `BareJournalError` with its path. A removal that stops partway
leaves `.container-pods-<name>.retired-<uuid>` and a matching `.receipt` under
`root`; `list` omits that pod, and later operations on the name raise
`BareJournalError` while its files cannot be deleted. That error names the stage
journal path, not these files. Clear what prevents the deletion, then repeat
`forceRemove`. Acknowledged publication succeeds even when stage cleanup fails. The next locked operation retries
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

# Mutation failures

See [failure outcomes](failure-outcomes.md) for dispatch classifications and recovery observations.
