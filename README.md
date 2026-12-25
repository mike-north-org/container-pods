# container-pods

container-pods helps developers building workspace platforms create and run
**pods**: development workspaces in LXD containers or directories on bare
macOS and Linux hosts. Your program chooses where pods run and what resources
they receive; the library provides the operations and observations. Bare pods
run with the host user's access and provide no isolation or resource limits.

Install the library in your Node.js 22.14+ application with `npm install container-pods@0.1.0`.
To try a pod, choose one of the paths below. Both examples create a pod, check
it, and remove it before exiting.

## Get a pod running

The LXD and bare examples live in the repository, not the npm package. The commands
below clone the release and build it in a new `container-pods` directory.

### LXD

You need an initialized LXD daemon, an accessible `lxc` client, a storage pool,
permission to apply instance settings, and guest-visible cgroup v2 memory
control. CI exercises the `5.21/stable` and `latest/stable` channels, currently
the 5.21 and 6.10 series. Separately, conditional instance writes require a
plain numeric version at least 5.18, or at least 5.0.3 in the 5.0 series;
suffixed versions such as `6.10-rc1` are refused.
Choose a local daemon socket and pool, then import a container image
into the default project. Export `LXD_EXAMPLE_SOCKET`, `LXD_EXAMPLE_POOL`,
`LXD_EXAMPLE_IMAGE` (a new local alias), and `LXD_EXAMPLE_HELPER` (`direct`
or `sudo`), then copy and run the following commands in a directory that does
not contain `container-pods`. They are also in the [LXD script](examples/lxd/quickstart.sh):

```sh examples/lxd/quickstart.sh
#!/usr/bin/env bash
set -euo pipefail
git clone --branch v0.1.0 https://github.com/mike-north-org/container-pods.git container-pods
cd container-pods
npm ci
npm run build
LXD_SOCKET="$LXD_EXAMPLE_SOCKET" lxc --force-local --project default image copy ubuntu-minimal:24.04 local: --alias "$LXD_EXAMPLE_IMAGE"
node --experimental-strip-types examples/lxd.ts
```

Set `LXD_EXAMPLE_HELPER=sudo` if the host helper needs passwordless sudo. The
example prints `running` after verification and `stopped` and `removed` as it
cleans up. LXD can retain image-owned storage and update image metadata. See
[the LXD example](examples/lxd.ts) and [host requirements](docs/lxd-driver.md#host-tools).

### Bare macOS or Linux

Install Python 3.12+ with its standard library: use the
[python.org installer](https://www.python.org/downloads/), Homebrew
(`brew install python`) or [uv](https://docs.astral.sh/uv/) on macOS; on Linux
use a distribution package such as Ubuntu 24.04's `python3`, or uv. Select its
absolute path and create a dedicated directory owned by your user. The user
must be allowed to set nice to 19 and, on macOS, set and observe the Darwin
background mark. Boot ID and memory readings must be accessible.

Export `BARE_EXAMPLE_ROOT` and `BARE_EXAMPLE_PYTHON` with your absolute paths and
copy and run the following commands in a directory that does not contain
`container-pods`. They are also in the [bare script](examples/bare/quickstart.sh):

```sh examples/bare/quickstart.sh
#!/usr/bin/env bash
set -euo pipefail
git clone --branch v0.1.0 https://github.com/mike-north-org/container-pods.git container-pods
cd container-pods
npm ci
npm run build
node --experimental-strip-types examples/bare.ts
```

`inspection=ok` and `running` confirm admission opened; `stopped` and `removed`
followed by exit zero confirm the complete run. The example creates its own
image and temporary workspace. See [bare node inspection](docs/bare-drivers.md).

## Everyday operations

Your application supplies the node executor, image, name and admission fence.
The following bare-host example uses an existing root and image directory. Set
`POD_ROOT`, `POD_IMAGE` and `POD_PYTHON` to absolute paths before running it.
The same lifecycle methods are available on an LXD driver; see the
[LXD driver reference](docs/lxd-driver.md) for its configuration.
Save it as `pod.mts` in your application and run
`node --experimental-strip-types pod.mts`. The example's fence always permits
admission; replace it with your application's admission decision.

```ts
import {
  createBareLinuxDriver,
  createBareMacosDriver,
  createLocalExec,
  readNode,
} from 'container-pods';
import { readMacosNode } from 'container-pods/readers';

const { POD_ROOT: root, POD_IMAGE: image, POD_PYTHON: python } = process.env;
if (!root || !image || !python) throw new Error('Set POD_ROOT, POD_IMAGE and POD_PYTHON');
if (process.platform !== 'darwin' && process.platform !== 'linux')
  throw new Error('Unsupported host');
const exec = createLocalExec();
const driver = (process.platform === 'darwin' ? createBareMacosDriver : createBareLinuxDriver)({
  exec,
  root,
  python,
  startFence: () => true,
});
const name = 'my-workspace';

try {
  await driver.create(image, name); // Create a stopped pod.
  await driver.start(name); // Open admission.
  const result = await driver.exec(name, ['/bin/echo', 'hello']);
  if (result.exitCode !== 0) throw new Error(result.stderr);
  console.log(result.stdout);
  const node =
    process.platform === 'darwin'
      ? await readMacosNode(exec, { python, clock: Date.now })
      : await readNode(exec, { clock: Date.now });
  console.log('node', node, 'pod', await driver.get(name), 'usage', await driver.samples(name));
  await driver.stop(name, { timeoutSeconds: 60 });
  await driver.remove(name);
} catch (error) {
  // A failed call may have changed the pod; observe before deciding what to do.
  try {
    console.error('observed pod:', await driver.get(name));
  } catch (observationError) {
    console.error('pod state unknown:', observationError);
  }
  throw error;
}
```

Resource samples report cumulative CPU nanoseconds as `bigint` so their values
remain exact beyond JavaScript's safe integer range. Memory, swap, and disk
usage are gauges reported as numbers. Unavailable values are omitted; LXD also
omits ambiguous zeroes and CPU for stopped instances. An invalid CPU reading
does not hide other available measurements.

`pendingOperations` returns `{ pending, skipped }`. A positive `skipped` count
means some operation rows could not be interpreted, so a false `pending` value
does not establish that no matching operation exists. Null LXD status codes are
accepted and do not count as skipped.

A nonzero guest exit is returned in the result. A rejected operation may leave
changes behind; serialize lifecycle operations and inspect the node before
retrying or cleaning up. See [error and recovery details](docs/bare-drivers.md)
and [LXD operations](docs/lxd-driver.md). Mutation errors report whether a request was
not applied, refused, or has an uncertain outcome; see [failure outcomes](docs/failure-outcomes.md)
for recovery observations. Library-created error messages contain fixed wording and
identifiers; `providerDiagnostic` and caller-provided error causes are untrusted and may
contain submitted configuration.

## Reference

See [LXD](docs/lxd-driver.md), [bare drivers](docs/bare-drivers.md),
[Docker Engine beta](docs/docker-driver.md),
[templates](docs/templates.md), [settings](docs/settings.md),
[readers](docs/readers.md), [process launcher](docs/process-launcher.md),
[node runtime](docs/node-runtime.md), [conformance](docs/conformance.md), and
[development and release](docs/overview.md).

## What is not supported yet

Post-launch process control ([#8](https://github.com/mike-north-org/container-pods/issues/8))
and devcontainer templates on bare hosts are not supported.

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and the
[MIT License](LICENSE).

## Docker Engine (beta)

The [Docker provider](docs/docker-driver.md) is a separate beta outside the 0.1.0 support set.
Its API may change independently of the supported drivers.
The [installed template example](docs/docker-driver.md#run-the-installed-example)
reads a devcontainer.json and starts a fenced workspace.

Use `inspectDockerNode` and `createDockerDriver` from `container-pods`. Support covers
rootful Linux Engine with cgroup v2 and default runtime `runc`. The helper must
share the daemon’s PID and user namespaces. Docker Desktop is unverified.
Exec requires the audited Engine
29.10.1 build. The node needs Python 3.10+, a direct trusted Unix socket and
permission to verify the root daemon through procfs.

Pass the probe your `exec`, absolute `python`, `socket` and `stateDirectory` paths
and `timeoutMs` per helper. Verify the observed Engine ID before using it as
`daemonId`. Supply the trusted `dockerd` path, a namespace, an existing private
0700 state directory under protected ancestors, a full local image ID at creation (`sha256:` plus 64 lowercase hex digits),
`command` (argv or `'image'`), `stopSignal`, restart grace `timeoutSeconds`,
`memorySwap`, a `canStart` fence and a synchronous `authorize` callback.
Keep the socket, directory identity and locks stable. Grant local, exclusive,
quiescent control only after reconciling previous operations. Pending checks
alone cannot establish quiescence. Each container runs the chosen command as PID 1.

- Pass a unique non-secret token in create or launch metadata. Creation keys are
  immutable and visible in labels. Never write the token with `setMetadata`.
  After failure use `resolveCreation` and guard subsequent calls with the full
  `expectedInstanceId`. List observes rows separately and rejects oversized
  inventory (4 MiB) without returning partial rows.
- Capabilities are pause and memory-cap. Only setting `memoryMax` can write.
  Choose `memorySwap` as combined bytes, `'unlimited'` or `'disabled'`. Updates
  require explicit `cgroupParent: 'system.slice'` and delegated controls.
  After ambiguity, establish quiescence and renew authority before reapplying
  the same pair to the same ID. This is a new write. Only `enforced` confirms
  both Engine and live limits. Zero-write outcome labels are best effort under
  forbidden outside changes.
- Exec returns Engine-delivered bytes. Background writers holding output open
  more than two seconds after exit may cause lost bytes despite normal status.
  Withhold start, restart and resume grants after uncertain exec until reconciled.
- Use `buildTemplate` for an explicitly approved offline BuildKit context and all its
  dependencies. Pass the resulting digest-pinned image plan to `createTemplate`.
- After a fenced start, `runTemplateHooks(plan, name, instanceId)` explicitly
  runs lifecycle commands on that running publication. Starts never replay them.
- Template creation, start and hooks are separate calls. Archive import/export,
  IP pinning, TUN, runtime tmpfs, CPU weight, nice and memory clear are unsupported.
