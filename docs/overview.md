# container-pods

Provision and run development workspaces ("pods") on nodes.

A **pod** is a development workspace and the unit this library manages. A
pod lives somewhere: in a **container** (for example an LXD container), or
as a plain folder on a bare host such as macOS, where the only control is
the prioritization the operating system allows.

container-pods is mechanism and observation only. It prepares nodes, drives
the place a pod lives, applies limits and prioritization settings it is
given, and reports capacity, use and health. It makes no decisions and has
no placement or resource-setting policy defaults: the program that embeds it decides what to run where,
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

## Development

The single-file [bare example](../examples/bare.ts) uses `BARE_EXAMPLE_PYTHON`
for the absolute path to Python 3.12 or newer and `BARE_EXAMPLE_ROOT` for an
existing, dedicated directory owned by the caller. It creates and removes a
pod and an image inside an invocation-owned directory. The [LXD example](../examples/lxd.ts)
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

See [the release checklist](releasing.md) for versioning and verification.

Publishing a GitHub release tagged `vX.Y.Z` publishes that version to npm
from `.github/workflows/release.yml` using npm trusted publishing (no
stored token). The job runs in the `npm` environment, so required
reviewers on that environment approve each publish. A tag with a
prerelease part, such as `v0.1.0-alpha.1`, is published under the
`next` dist-tag; others go to `latest`.

## License

MIT
