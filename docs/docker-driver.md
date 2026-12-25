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
