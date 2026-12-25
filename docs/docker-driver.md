# Docker Engine beta

Docker is outside the 0.1.0 support set. The [beta exports](api-audit.md#docker-beta-exports)
are available from the package root. See the [host and configuration requirements](../README.md#docker-engine-beta).

## Selecting a workspace

Use `inspectDockerNode` to check visibility. Match the observed daemon ID against
the intended host before constructing a driver. Keep its socket, state directory,
protected ancestors and lock files stable throughout each container's lifetime.
The probe does not authorize writes.

Use `createDockerDriver` with a caller-controlled start fence and fresh grants.
Provide a full local image ID (`.Id`), an explicit workspace command or image defaults, and a
graceful signal handled by PID 1. A start can fail after creation succeeds.
Publish a unique non-secret token in the initial metadata and use
`resolveCreation` after failure. Preserve the full container ID returned by
`get`. Docker accepts `expectedInstanceId` on reads, metadata changes, apply
and exec in addition to the shared lifecycle fences.

## Uncertain operations

Serialize writes and withhold further grants until earlier work is reconciled.
A negative pending check cannot rule out delayed Engine work. For a memory
update, explicitly reapply the same pair after renewing authority. Only
`enforced` verifies both the live and stored limits.

Exec buffers input and output. Base64 input shares a 4 MiB frame with command
and control data. Combined output is limited to 3 MiB minus 4096 bytes.
After upgrade, the Engine can append a late attachment diagnostic to stdout
even when the process exit is verified. The driver preserves those bytes.
It cannot distinguish them from guest text. HTTP errors, broken framing,
detected I/O failures and missing or conflicting exit evidence still prevent
a definite result. Never treat output as a trusted control signal.
If a background process keeps a stream open for more than two seconds after
the command exits, the Engine can cut off output despite a normal exit status.
`DockerUncertainExecError.untrustedOutput()` returns copies of unverified
partial bytes that may contain secrets. Avoid logging or persisting them whole.

## Building a template image

For a build plan, call `driver.buildTemplate(plan, options)` first. Pass its
returned image plan to `createTemplate`. A build never publishes a pod.
Use `DockerBuildOptions` to grant read access to a dedicated, stable node
directory. Set `configDirectory` and `contextDirectory` to absolute paths.
The latter must exactly match the resolved context. Neither path can contain
parent traversal. Keep untrusted writers out of the tree and its ancestors.

Set `maxBytes` for total regular file bytes (up to 64 MiB) and `maxMembers`
for all entries (up to 16,384). The helper includes every file. It refuses
ignore files, links, special files, mounted contexts and nested mounts.
Relative names use ASCII letters, digits, dots, underscores, plus and minus
and fit in 99 bytes. The helper builds a sorted USTAR archive in node memory,
with numeric owner and group zero, permission bits and whole-second mtimes.

**Beta builds are offline.** Obtain images separately. Use `scratch` or a full
local Engine image ID (`sha256:` plus 64 lowercase hex digits) for the single
FROM and a full local ID for image COPY --from. Tags, registry references,
remote frontends, ADD, ONBUILD, VOLUME, RUN flags (including cache mounts),
directives, comments, substitutions, continuations and heredocs are refused.
The supported ASCII subset includes simple shell RUN, two-path COPY with
explicit sources and literal single key=value LABEL with portable tokens.
Use a dedicated subdirectory instead of COPY of the entire context.

The pinned built-in frontend receives scratch stages only, with networking
disabled for RUN and no registry resolver inputs. Each named local image is
inspected and exported by ID before approval. To avoid registry fallback,
the helper stages verified filesystem bytes as local tar inputs. The beta
supports plain single-layer Linux images without inherited commands,
custom environment, labels, volumes, triggers, special files or links.
Up to eight dependencies may contribute 64 MiB combined. Context names
starting with `.cp-layer-` are reserved for the compiled recipe and staged
layers. COPY sees the original Dockerfile bytes. Each Engine export must fit
64 MiB including the enclosing archive and HTTP framing, independently of
the combined uncompressed layer budget. The base must match the Engine's
Linux architecture. Its OS, architecture and variant select the explicit
build target and must match the exported image after BuildKit normalization.
For example, `linux/amd64/v1` and `linux/amd64` are equivalent.

RUN uses standard Engine container isolation with no network, host file or
socket mounts, daemon credentials or prior build cache. Steps can read and
persist kernel information exposed through uname, procfs and sysfs, including
the boot ID, CPU and memory information. BuildKit's generated
`/etc/resolv.conf` exposes host DNS resolver configuration and may be reused
across builds. These inputs are outside the approval digest. Avoid RUN if
their disclosure is unacceptable.

The synchronous `authorize` callback receives the exact staged archive digest,
Dockerfile path, context path, daemon ID and Engine version. Approval covers
local exclusive control, quiescence and all named dependencies. The archive
includes the compiled recipe and target, original recipe and verified local layers.
A fresh snapshot must match before submission. Progress must fit the 4 MiB
response budget. The driver verifies the exported ID and checks metadata
again. A stream error even under HTTP 200 leaves the outcome indeterminate
because cache or an image may already exist. Reconcile before another build.

## Creating a stopped pod from a template

Pass a successful planner result's `value` to `driver.createTemplate(plan, name, { metadata })`.
Supply a unique non-secret creation token in metadata. The driver checks authority,
then the name fence before node access. It inspects the supplied full local
image ID (`.Id`) before creation and again under the name lock. Both
inspections must return that exact ID. It publishes the token and immutable
configuration in one create request. It verifies the
stopped publication and returns its full `instanceId` and parsed `settings`
outcomes. Use `resolveCreation` after an uncertain result. No automatic cleanup
or retry occurs.

Only image plans are executable here. The image must supply `/bin/sh` and
`sleep` for the template idle command, which handles TERM independently of the
plain driver command and signal. Creation disables inherited image health checks
and requires a private cgroup namespace. The driver verifies both before returning. The driver does not run the container or any
hook during creation. Remote user, probe and remote environment apply to hooks
only. Ordinary starts do not run template hooks.

After starting the returned ID, call `driver.runTemplateHooks(plan, name, instanceId)`
once with the original plan. This explicit call authorizes the declared commands
again on every invocation. Keep the image, shell startup files, guest accounts
and run stable. No workspace mount or UID synchronization is inferred.
Engine exec selects the user and groups. Preparation requires a unique passwd
entry, accessible absolute home, /bin/cat and procfs. A configured HOME for a
non-root account must be usable or the account home is selected. Shell probing
supports sh, bash, dash, ash, ksh and zsh with cat or printenv on PATH.
Probe commands have a ten-second ceiling and failures stop preparation.
The configured environment is overlaid with the probe (excluding PWD and
merging PATH), then remoteEnv. The merge follows the CLI's no-system-change
branch. Unlike the CLI with a root shell and system changes enabled, it
reinserts missing container entries, skipping missing /sbin components for
non-root users. Template variables require portable names. Probe output can
also carry Bash exported functions.

Hook terminals have 24 rows and 80 columns. Stdin stays attached without
forwarding caller input. Interactive reads can reach the exec timeout.
Strings use /bin/sh -c and arrays go directly to terminal exec. Named peers
run concurrently and results preserve their names and stage order. Exit 130
allows later stages. Other nonzero exits stop the sequence. A null exit means
there is no verified status. Check the step's outcome and non-enumerable
cause for admission failures. Caller callbacks may include private data. Withhold further grants until reconciled. Hook
output is discarded and the normal buffered exec limits apply.

Only a memoryMax set with explicit system.slice placement, delegated controls
and a compatible combined total can change settings. Unsupported changes reject
the whole request before publication. The verified stored pair is configured-only.
No live enforcement can be established until the pod runs.

For binds, supply `authorizeBinds(name)` independently of template input. Return
approved source, target and readonly tuples. Grant only dedicated data directories,
never control paths, sockets or credentials. The helper and daemon must share
the mount namespace and the same filesystem root and root mount. The observed
Docker data directory must be verifiable and disjoint from the source. All parent directories must be root-owned and protected
from group and other writes. Keep sources stable, including across other grants,
and prevent guests from modifying ancestors for the entire lifetime. The driver
checks grants before image lookup and publication, records directory identities
in visible labels, and verifies grants, identities and nonrecursive mount options
on start, restart and resume. Denial during restart may leave the pod stopped.

Bind destinations and their ancestors must already be distinct, symlink-free
directories. The helper reads the pinned image archive before publication and the
stopped container filesystem archive before start. It checks directory entries
without extracting files. Missing evidence, ambiguous layer changes or unsupported
compression prevent admission. Each archive response including framing and the
combined uncompressed image layers must fit within 64 MiB each. These limits
apply only to templates with binds.

## Run the installed example

Docker is beta outside the 0.1.0 support set. Clone the
[repository](https://github.com/mike-north-org/container-pods) at a revision
containing this guide. In its root run `npm ci`, then `npm run build`, then
`npm pack`. In a fresh Node.js 22.14+ project run `npm install /absolute/path/to/archive.tgz`
using the filename printed by npm pack.

Copy `node_modules/container-pods/examples/docker/devcontainer.json` to
`devcontainer.json` or save the following JSON. Replace the all-zero placeholder
before running. Choose a trusted local Linux image meeting the shell and
account requirements above. On the intended Engine, resolve it yourself with
`docker image inspect --format '{{.Id}}' example:dev` and verify the result
against the image you intended. Paste the entire ID into `image`.
The driver accepts only `sha256:` followed by 64 lowercase hex digits.
Use the full local image ID (`.Id`). On the containerd store this can be a
manifest or index digest. The driver refuses tags, `name@digest` and
abbreviated IDs. It never resolves names or pulls images.

```json examples/docker/devcontainer.json
{
  "image": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
  "userEnvProbe": "none",
  "postCreateCommand": ["/bin/sh", "-c", "echo ready > /tmp/ready"]
}
```

Run `node node_modules/container-pods/examples/docker.mjs --plan` to check
the plan without contacting the Engine. Review the reported keys and every
command. The [example](../examples/docker.mjs) accepts image plans without
binds or settings. For a build plan, first call `driver.buildTemplate` with
the explicit grants above and use its returned image plan.

Set `POD_SOCKET`, `POD_PYTHON`, `POD_DOCKERD` and `POD_STATE` to the absolute
paths of the Engine socket, Python interpreter, daemon executable and private
state directory. Set `POD_ENGINE` to the independently verified daemon ID.
Only proceed on the local host with exclusive control of the unused
`tutorial` namespace and no pending operations. The example grants start
and mutation authority for that single invocation.

Run `node node_modules/container-pods/examples/docker.mjs --run-exclusive`.
It creates a stopped `workspace`, prints its ID, starts that exact publication,
runs the hooks and checks for running status. It leaves the pod running.
Keep the ID for fenced stop and removal. Before creation the example prints a fresh token and publishes it as immutable
metadata. Save it. If the reply is lost, use the same driver configuration
and call `resolveCreation(driver, 'workspace', 'creationToken', token)` from
the package root. Only a matching result with a full instance ID identifies
this attempt. Absence can precede delayed publication. Never reuse the token
or set its key later. Reconcile pending work and reestablish quiescence
before granting another write, even after a match. Do not replay blindly.

## Planning a devcontainer

Use `parseDockerTemplate(json)` from the package root for Docker. The separate
`parseTemplate` and `convergeTemplate` APIs remain specific to LXD. The Docker
planner reads JSONC with comments and trailing commas and rejects duplicate keys.
On success, inspect `value.honouredKeys` and `value.ignoredKeys`. On failure,
`error` reports the first problem encountered. After JSONC decoding, unsupported
top-level keys are refused in object key enumeration order before active values
are validated. Array-index keys come first in ascending numeric order.
Empty hooks, environment maps, mount lists and empty settings declarations are
reported as ignored. The planner has no executor and never reads
the node. A plan grants no authority
to read a context, build an image, mount a directory or run a hook.

## Property coverage

The [pinned schema](https://github.com/devcontainers/spec/blob/c95ffeed1d059abfe9ffbe79762dc2fa4e7c2421/schemas/devContainer.base.schema.json) defines the following properties. Refused rows show the exact planner error. Empty declarations follow the rules above. Unknown keys and substitutions in active values are refused.

| Property                      | Outcome   | Contract                                                                                                                                                                                                                                                            |
| ----------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image`                       | Supported | Full local image ID (`.Id`) only (sha256: plus 64 lowercase hex digits). The caller resolves names. Tags and `name@digest` are refused.                                                                                                                             |
| `dockerFile`                  | Supported | Relative to config. Planning can accept leading .. but build refuses parent traversal before node access. Context defaults to the recipe directory and must contain it. Use one source form.                                                                        |
| `context`                     | Supported | Relative to config. Planning can accept leading .. but build refuses parent traversal before node access. Context defaults to the recipe directory and must contain it. Use one source form.                                                                        |
| `build`                       | Supported | Relative to config. Planning can accept leading .. but build refuses parent traversal before node access. Context defaults to the recipe directory and must contain it. Use one source form.                                                                        |
| `build.dockerfile`            | Supported | Relative to config. Planning can accept leading .. but build refuses parent traversal before node access. Context defaults to the recipe directory and must contain it. Use one source form.                                                                        |
| `build.context`               | Supported | Relative to config. Planning can accept leading .. but build refuses parent traversal before node access. Context defaults to the recipe directory and must contain it. Use one source form.                                                                        |
| `containerEnv`                | Supported | Portable names and literal strings.                                                                                                                                                                                                                                 |
| `remoteEnv`                   | Supported | Literal hook overlay after probing. No null unsets.                                                                                                                                                                                                                 |
| `containerUser`               | Supported | Container account or UID with optional group.                                                                                                                                                                                                                       |
| `remoteUser`                  | Supported | Hook account or UID, otherwise inherits container user.                                                                                                                                                                                                             |
| `userEnvProbe`                | Supported | All four modes. Default loginInteractiveShell.                                                                                                                                                                                                                      |
| `updateRemoteUserUID`         | Supported | Only false. No UID synchronization.                                                                                                                                                                                                                                 |
| `overrideCommand`             | Supported | Only true or omitted. Uses the idle command.                                                                                                                                                                                                                        |
| `init`                        | Supported | True requests Engine init. False or omission disables it.                                                                                                                                                                                                           |
| `mounts`                      | Supported | Explicit bind strings only. Canonical absolute non-root paths, bind-recursive=disabled and optional readonly. Last identical target wins. No overlapping sources or nested targets.                                                                                 |
| `onCreateCommand`             | Supported | Stage in listed order. Shell string, argv or parallel named commands.                                                                                                                                                                                               |
| `updateContentCommand`        | Supported | Stage in listed order. Shell string, argv or parallel named commands.                                                                                                                                                                                               |
| `postCreateCommand`           | Supported | Stage in listed order. Shell string, argv or parallel named commands.                                                                                                                                                                                               |
| `postStartCommand`            | Supported | Stage in listed order. Shell string, argv or parallel named commands.                                                                                                                                                                                               |
| `postAttachCommand`           | Supported | Stage in listed order. Shell string, argv or parallel named commands.                                                                                                                                                                                               |
| `customizations`              | Supported | Only container-pods.settings. Other tools are ignored. Creation checks support separately.                                                                                                                                                                          |
| `name`                        | Ignored   | Reported without effect.                                                                                                                                                                                                                                            |
| `shutdownAction`              | Ignored   | Reported without effect.                                                                                                                                                                                                                                            |
| `portsAttributes`             | Ignored   | Reported without effect. Entire subtree: `portsAttributes[].elevateIfNeeded`, `portsAttributes[].label`, `portsAttributes[].onAutoForward`, `portsAttributes[].protocol`, `portsAttributes[].requireLocalPort`.                                                     |
| `otherPortsAttributes`        | Ignored   | Reported without effect. Entire subtree: `otherPortsAttributes.elevateIfNeeded`, `otherPortsAttributes.label`, `otherPortsAttributes.onAutoForward`, `otherPortsAttributes.protocol`, `otherPortsAttributes.requireLocalPort`.                                      |
| `waitFor`                     | Ignored   | Reported without effect.                                                                                                                                                                                                                                            |
| `secrets`                     | Ignored   | Reported without effect. Entire subtree: `secrets[].description`, `secrets[].documentationUrl`.                                                                                                                                                                     |
| `$schema`                     | Ignored   | Reported without effect.                                                                                                                                                                                                                                            |
| `features`                    | Refused   | Unsupported template key: features (Feature resolution and installation are unavailable) Entire subtree: `features.fish`, `features.gradle`, `features.homebrew`, `features.jupyterlab`, `features.maven`.                                                          |
| `overrideFeatureInstallOrder` | Refused   | Unsupported template key: overrideFeatureInstallOrder (Feature installation is unavailable)                                                                                                                                                                         |
| `dockerComposeFile`           | Refused   | Unsupported template key: dockerComposeFile (only a single container is supported)                                                                                                                                                                                  |
| `service`                     | Refused   | Unsupported template key: service (Compose services are unavailable)                                                                                                                                                                                                |
| `runServices`                 | Refused   | Unsupported template key: runServices (Compose services are unavailable)                                                                                                                                                                                            |
| `workspaceMount`              | Refused   | Unsupported template key: workspaceMount (no local workspace is available)                                                                                                                                                                                          |
| `workspaceFolder`             | Refused   | Unsupported template key: workspaceFolder (no local workspace is available)                                                                                                                                                                                         |
| `appPort`                     | Refused   | Unsupported template key: appPort (direct routing isolation cannot be verified)                                                                                                                                                                                     |
| `forwardPorts`                | Refused   | Unsupported template key: forwardPorts (port publishing cannot tunnel to guest loopback)                                                                                                                                                                            |
| `initializeCommand`           | Refused   | Unsupported template key: initializeCommand (host execution is unavailable)                                                                                                                                                                                         |
| `privileged`                  | Refused   | Unsupported template key: privileged (privileged execution is unavailable)                                                                                                                                                                                          |
| `capAdd`                      | Refused   | Unsupported template key: capAdd (additional capabilities are unavailable)                                                                                                                                                                                          |
| `securityOpt`                 | Refused   | Unsupported template key: securityOpt (security overrides are unavailable)                                                                                                                                                                                          |
| `runArgs`                     | Refused   | Unsupported template key: runArgs (arbitrary runtime arguments are unavailable)                                                                                                                                                                                     |
| `hostRequirements`            | Refused   | Unsupported template key: hostRequirements (hardware admission is unavailable) Entire subtree: `hostRequirements.cpus`, `hostRequirements.gpu`, `hostRequirements.gpu.cores`, `hostRequirements.gpu.memory`, `hostRequirements.memory`, `hostRequirements.storage`. |
| `additionalProperties`        | Refused   | Unsupported template key: additionalProperties (unknown property)                                                                                                                                                                                                   |
| `build.args`                  | Refused   | Unsupported template key: build.args (only dockerfile and context are supported)                                                                                                                                                                                    |
| `build.cacheFrom`             | Refused   | Unsupported template key: build.cacheFrom (only dockerfile and context are supported)                                                                                                                                                                               |
| `build.options`               | Refused   | Unsupported template key: build.options (only dockerfile and context are supported)                                                                                                                                                                                 |
| `build.target`                | Refused   | Unsupported template key: build.target (only dockerfile and context are supported)                                                                                                                                                                                  |
| `mounts[].source`             | Refused   | Unsupported template key: mounts[0] (expected explicit bind strings)                                                                                                                                                                                                |
| `mounts[].target`             | Refused   | Unsupported template key: mounts[0] (expected explicit bind strings)                                                                                                                                                                                                |
| `mounts[].type`               | Refused   | Unsupported template key: mounts[0] (expected explicit bind strings)                                                                                                                                                                                                |
| `image` (other forms)         | Refused   | Unsupported template key: image (Resolve the image name to a full image ID first (sha256: followed by 64 lowercase hex digits).)                                                                                                                                    |
