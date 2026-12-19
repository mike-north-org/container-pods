# container-pods

container-pods provisions and runs development workspaces (“pods”) in LXD
containers or directories on bare macOS and Linux hosts. It provides mechanism
and observation: it applies settings supplied by the caller and reports capacity,
use and health. The embedding program decides what to run, where to run it,
and what settings to apply. Bare pods do not isolate processes or impose resource
limits.

**Status:** early; the public API is not stable yet.

## Install

Requires Node.js 22.14 or later on the machine running the embedding program.
To install the library in your embedding program:

```sh
npm install container-pods
```

## Prerequisites

- **LXD:** an initialized LXD daemon and `lxc` client with access to the target
  project. CI covers LXD 5.21 LTS and latest stable. Conditional instance writes
  require 5.18 or later, or 5.0.3 on the 5.0 series. The quickstart requires
  guest-visible cgroup v2 memory enforcement and permission to apply instance
  settings. Live CPU weight enforcement additionally needs a local Unix-socket remote,
  `sh`, `curl` with Unix-socket support, POSIX `awk`, util-linux `nsenter`, and
  permission to write host cgroups. Template hooks
  have additional [guest tool requirements](docs/templates.md).
  Tools run where the supplied `Exec` runs: remote discovery needs `printenv`,
  `env`, `which`, `readlink -f`, `test` and, for HTTPS, `cat`; conditional
  requests need `curl` with `--fail-with-body` (7.76.0 or later). Export needs
  `sh`, `mktemp`, `rm` and `mv` supporting `-fT`. See the
  [LXD driver](docs/lxd-driver.md#host-tools) and [settings](docs/settings.md).
- **Bare macOS:** Python 3.12+ with its standard library. Install via the
  [python.org installer](https://www.python.org/downloads/), Homebrew
  (`brew install python`), or [uv](https://docs.astral.sh/uv/)
  (`uv python install 3.12`). Select its absolute path.
- **Bare Linux:** Python 3.12+ with its standard library. Use your distribution's
  package (for example `python3` on Ubuntu 24.04), or uv. On supported Ubuntu
  releases, the [deadsnakes PPA](https://launchpad.net/~deadsnakes/+archive/ubuntu/ppa)
  offers additional versions. Use an existing dedicated root and an absolute
  image directory. See [inspection and setup](docs/bare-drivers.md).

## Quickstart

The examples are repository files and are not included in the npm package.
Obtain a checkout and build it before running them:

```sh
git clone https://github.com/mike-north-org/container-pods.git
cd container-pods
npm ci
npm run build
```

**LXD:** choose an existing storage pool, local container image alias or
fingerprint in the default project, and daemon socket. For example, import an
image into the selected socket, then run [the example](examples/lxd.ts):

```sh
LXD_SOCKET=/var/snap/lxd/common/lxd/unix.socket lxc --force-local --project default image copy ubuntu-minimal:24.04 local: --alias container-pods-example
LXD_EXAMPLE_POOL=default LXD_EXAMPLE_IMAGE=container-pods-example LXD_EXAMPLE_SOCKET=/var/snap/lxd/common/lxd/unix.socket LXD_EXAMPLE_HELPER=direct node --experimental-strip-types examples/lxd.ts
```

Adjust the pool and socket for your node. Set `LXD_EXAMPLE_HELPER=sudo` if the
host-side helper needs passwordless sudo. The example prints `running` after
verification, then stops and removes the pod and its profile. LXD may retain
image-owned storage volumes and update image metadata.

**Bare macOS and Linux:** create an existing dedicated directory owned by your
user, and select the absolute path to Python 3.12+. For example, substitute your
own paths before running [the example](examples/bare.ts):

The host user must be allowed to set nice to 19 and, on macOS, set and observe
the Darwin background mark. Boot ID and memory readings must be accessible.

```sh
BARE_EXAMPLE_ROOT=/absolute/path/to/dedicated-root BARE_EXAMPLE_PYTHON=/absolute/path/to/python3 node --experimental-strip-types examples/bare.ts
```

The example inspects the node, creates a temporary image and pod, and prints
`inspection=ok` and `running` when admission is running. It then stops and
removes the pod and temporary files. `stopped` and `removed` followed by exit
status zero confirm a complete run. See [bare node inspection](docs/bare-drivers.md).

## What is not supported yet

Docker, post-launch process control ([#8](https://github.com/mike-north-org/container-pods/issues/8)),
and devcontainer templates on bare hosts are not supported. Templates target LXD
only in the first release.

## Reference

- [LXD driver and node preparation](docs/lxd-driver.md)
- [Bare drivers](docs/bare-drivers.md)
- [Container templates](docs/templates.md)
- [Settings](docs/settings.md)
- [Node readers](docs/readers.md)
- [Process launcher](docs/process-launcher.md)
- [Node runtime](docs/node-runtime.md)
- [Conformance suite](docs/conformance.md)
- [Command execution, development and release reference](docs/overview.md)

See [CONTRIBUTING.md](CONTRIBUTING.md) for checks and [SECURITY.md](SECURITY.md)
for vulnerability reporting. Licensed under the [MIT License](LICENSE).
