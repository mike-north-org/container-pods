# Changelog

Each release has its own `## VERSION` heading, including prereleases.

## 0.1.0-rc.1

- Release candidate for the initial 0.1.0 features below.

## 0.1.0

- Report missing and damaged bare pods accurately when refusing exec.
- Recognize macOS bare pod processes across host time zone changes.
- Before upgrading from a development build, stop the processes in bare macOS pods.
- Manage workspace lifecycles and run commands on bare macOS and Linux hosts or in LXD containers.
- Use the Docker Engine driver and node probe as a separate Linux cgroup v2 beta outside the supported driver set.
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
