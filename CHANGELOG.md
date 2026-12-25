# Changelog

Each release has its own `## VERSION` heading, including prereleases.

## Unreleased

- Add the Docker Engine driver and node probe as a separate Linux cgroup v2 beta outside the 0.1.0 support set.

## 0.1.0-rc.1

- Release candidate for the initial 0.1.0 features below.

## 0.1.0

- Create and manage development workspaces on bare macOS and Linux hosts or in LXD containers.
- Run commands, configure supported resource settings, and observe node and workspace state.
- Launch supported devcontainer configurations and consume collector reports from a caller-provided connection.
- Launch and observe systemd transient services with caller-supplied settings.
- Inspect bare nodes, observe boot identity, and guard lifecycle operations with pod incarnation identities.
