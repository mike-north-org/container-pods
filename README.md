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

```sh
npm install container-pods
```

## Prerequisites

- **LXD:** an initialized LXD daemon and `lxc` client with access to the target
  project. CI covers LXD 5.21 LTS and latest stable. Conditional instance writes
  require 5.18 or later, or 5.0.3 on the 5.0 series. cgroup v2 is needed for
  CPU weight enforcement; that operation also needs a local Unix-socket remote,
  `sh`, `curl` with Unix-socket support, POSIX `awk`, util-linux `nsenter`, and
  permission to write host cgroups. Template hooks
  have additional [guest tool requirements](docs/templates.md).
  Tools run where the supplied `Exec` runs: remote discovery needs `printenv`,
  `env`, `which`, `readlink -f`, `test` and, for HTTPS, `cat`; conditional
  requests need `curl` with `--fail-with-body` (7.76.0 or later). Export needs
  `sh`, `mktemp`, `rm` and `mv` supporting `-fT`. See the
  [LXD driver](docs/lxd-driver.md#host-tools) and [settings](docs/settings.md).
- **Bare macOS:** Python 3.12 or later with its standard library, installed on
  the node. Obtain it from [python.org](https://www.python.org/downloads/) or
  your package manager, and supply its absolute path. Use an existing dedicated
  root directory and an absolute image directory.
- **Bare Linux:** the same Python and directory requirements as macOS. Obtain
  Python from your distribution or [python.org](https://www.python.org/downloads/).

## Quickstart

From a repository checkout, run `npm ci` and `npm run build` first.

- **LXD:** run `node --experimental-strip-types examples/lxd.ts`. The
  [example](examples/lxd.ts) uses the initialized default project and profile,
  `ubuntu-minimal:24.04`, and passwordless sudo for its CPU helper. It prints
  `running` after verifying the pod, then stops and removes it.
- **Bare macOS:** run `node --experimental-strip-types examples/bare.ts` with
  the dedicated root directory, image directory and absolute Python path
  configured as described in [the example](examples/bare.ts). See the
  [bare driver reference](docs/bare-drivers.md).
- **Bare Linux:** run `node --experimental-strip-types examples/bare.ts` with
  those same inputs on a Linux host; see [the example](examples/bare.ts) and
  [bare driver reference](docs/bare-drivers.md).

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
