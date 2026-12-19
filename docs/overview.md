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

The library reaches a node only through an `Exec` function, so a host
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

Publishing a GitHub release tagged `vX.Y.Z` publishes that version to npm
from `.github/workflows/release.yml` using npm trusted publishing (no
stored token). The job runs in the `npm` environment, so required
reviewers on that environment approve each publish. A tag with a
prerelease part, such as `v0.1.0-alpha.1`, is published under the
`next` dist-tag; others go to `latest`.

## License

MIT
