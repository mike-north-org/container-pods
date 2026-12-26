# Changelog

## 0.1.0-rc.0

### Minor Changes

- 4ea960c: Use the Docker Engine driver and node probe as a separate Linux cgroup v2 beta outside the supported driver set. Add the Docker beta template planner, offline builder, stopped creation and explicit hook runner with an installed example. Docker remains outside the 0.1.0 support set. Builds require local image IDs and use standard Engine isolation without networking. Kernel information and generated DNS configuration remain visible. Exec returns Engine-delivered bytes and can lose late output from background writers.
- 6659714: Allow callers to limit guest command execution time and buffered output.
- a8a6e63: - Report missing and damaged bare pods accurately when refusing exec.
  - Recognize macOS bare pod processes across host time zone changes.
  - Before upgrading from a development build, stop the processes in bare macOS pods.
  - Manage workspace lifecycles and run commands on bare macOS and Linux hosts or in LXD containers.
  - Configure supported settings, inspect nodes and observe workspace resource usage and boot identity.
  - Supply creation metadata, resolve uncertain creation outcomes and fence supported lifecycle operations by incarnation identity.
  - LXD creation configuration and metadata keys start with `user.` followed by at least one character, with no `=`, NUL or unpaired surrogates; use `apply` for supported resource settings and `setEnvironment` for guest environment variables.
  - Refuse ordinary bare workspace removal when process drainage cannot be established; provide explicit force removal, including for damaged pods.
  - Launch supported devcontainer configurations with the outcome of each failed step, and perform ordered LXD guest updates.
  - Bootstrap local LXD installations, prepare node resources, and converge supported templates on existing running containers.
  - Stream LXD command output and run interactive terminal sessions.
  - Launch and observe systemd transient services with caller-supplied settings.
  - Consume collector reports from a caller-provided connection using the beta runtime API.
  - Run published conformance cases against a driver implementation.
- 60948a2: Allow callers to bound LXD daemon steps and retain partial results when a step expires. Guest commands remain caller-controlled.

### Patch Changes

- 42cd21a: Validation refusals retain `ProcessLaunchRefusedError` and carry `not-applied`. Dispatched systemd launch failures now use a mutation error with `indeterminate`, so callers catching the refusal class should also handle mutation errors. Failed hook steps carry dispatch evidence when no exit was observed.
