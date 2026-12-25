# Docker Engine beta

Docker is outside the 0.1.0 support set. The [beta exports](api-audit.md#docker-beta-exports)
are available from the package root. See the [host and configuration requirements](../README.md#docker-engine-beta).

## Selecting a workspace

Use `inspectDockerNode` to check visibility. Match the observed daemon ID against
the intended host before constructing a driver. Keep its socket, state directory,
protected ancestors and lock files stable throughout each container's lifetime.
The probe does not authorize writes.

Use `createDockerDriver` with a caller-controlled start fence and fresh grants.
Provide a local image, an explicit workspace command or image defaults, and a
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
Descendants holding streams open can cause cutoff even on normal exit.
`DockerUncertainExecError.untrustedOutput()` returns copies of unverified
partial bytes that may contain secrets. Avoid logging or persisting them whole.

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
the node. Docker template execution is unavailable. A plan grants no authority
to read a context, build an image, mount a directory or run a hook.

| Input                                                                                                   | Docker plan                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `image`                                                                                                 | One local tagged reference or full image ID, using the driver's creation syntax.                                                                                                                                                                                         |
| `build.dockerfile`, `build.context` or legacy `dockerFile`, `context`                                   | Alternative to image. Local paths relative to the config directory. Context defaults to the Dockerfile's parent and must contain the file. Mixed forms and additional build options are refused.                                                                         |
| `containerEnv`, `remoteEnv`                                                                             | Portable variable names and literal strings, including empty values. No null unsets. Remote values overlay the probe for hooks.                                                                                                                                          |
| `containerUser`, `remoteUser`, `userEnvProbe`                                                           | Container and hook account selectors. Hooks inherit the container user unless overridden. All four probe modes, defaulting to `loginInteractiveShell`.                                                                                                                   |
| `updateRemoteUserUID`, `overrideCommand`, `init`                                                        | No local UID sync (false only). Idle command required (true or omitted). Only true requests init.                                                                                                                                                                        |
| `mounts`                                                                                                | Explicit `type=bind` strings with canonical absolute non-root paths, `bind-recursive=disabled` and optional readonly. Last identical target wins. Overlapping sources or nested targets are refused. Node-side stability and authorization remain separate requirements. |
| `onCreateCommand`, `updateContentCommand`, `postCreateCommand`, `postStartCommand`, `postAttachCommand` | In this order, with shell strings, literal argv or parallel named commands.                                                                                                                                                                                              |
| `customizations.container-pods.settings`                                                                | Parsed settings request. Planning cannot establish enforcement. Other tools' customizations are listed as ignored.                                                                                                                                                       |
| `name`, `shutdownAction`, `portsAttributes`, `otherPortsAttributes`, `waitFor`, `secrets`, `$schema`    | Ignored and reported.                                                                                                                                                                                                                                                    |
| `features`, `overrideFeatureInstallOrder`, `dockerComposeFile`, `service`, `runServices`                | Refused. No Feature installer or Compose service lifetime.                                                                                                                                                                                                               |
| `workspaceMount`, `workspaceFolder`, `initializeCommand`, `hostRequirements`                            | Refused. No checkout, host commands or hardware admission.                                                                                                                                                                                                               |
| `appPort`, `forwardPorts`                                                                               | Refused. Direct routing isolation is unverified and publishing cannot tunnel to guest loopback.                                                                                                                                                                          |
| `privileged`, `capAdd`, `securityOpt`, `runArgs`                                                        | Refused. No privilege overrides or arbitrary runtime flags.                                                                                                                                                                                                              |
| Unknown properties, unknown library customizations and substitutions in active fields                   | Refused to avoid dropping effects or reading ambient values.                                                                                                                                                                                                             |
