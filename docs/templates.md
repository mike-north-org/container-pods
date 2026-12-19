## Container templates

Templates use an LXD image booted by its own init. There is no local workspace,
OCI image metadata or image user, or attaching editor. Consequently, implicit
workspace mounts, OCI metadata labels and image user defaults, Docker's default
command override, and UID or GID synchronization with a local user do not apply.
The absent remote user is root. `updateRemoteUserUID` has no effect because
there is no local user to synchronize with.

`parseTemplate` accepts devcontainer JSONC with `image`, `containerEnv`, bind
`mounts`, `remoteUser`, `remoteEnv`, `userEnvProbe`, `forwardPorts`, the
`onCreateCommand`, `updateContentCommand`, `postCreateCommand`,
`postStartCommand`, and `postAttachCommand` lifecycle stages, and
`customizations.container-pods.settings`.
Bind mounts accept standard strings or objects with `type: "bind"`, absolute node
`source` and guest `target` paths, and an optional boolean `readonly`. Environment values must
be nonempty; null remote environment values are refused because unsetting an
inherited variable is not supported.

Lifecycle commands run as `remoteUser`, defaulting to root. The guest must be
able to resolve that account and initialize its supplementary groups. Hook
execution requires GNU coreutils 8.28 or newer (`/usr/bin/env` with `--chdir`),
`/usr/bin/setpriv`, `/usr/bin/cat`,
`/bin/sh`, and `/bin/true` in the guest. The environment probe uses
the selected user's shell, `/bin/cat` and, as a fallback, `/usr/bin/printenv`;
`/usr/bin/hostname` is used if the guest environment has no hostname.
GNU `env` uses `execvp`, which may run an executable text file without a shebang
through `/bin/sh`; a container runtime using direct exec would reject it. An
array command whose executable contains `=` is refused because `env` would
interpret it as an assignment.
`containerEnv` applies to the whole container, including root setup processes;
probed environment and `remoteEnv` are applied only after switching users.
GNU introduced `--chdir` in [coreutils 8.28](https://www.mail-archive.com/coreutils-announce@gnu.org/msg00076.html);
the default Ubuntu 24.04 CI image provides [coreutils 9.4](https://packages.ubuntu.com/noble/coreutils).
Hook environment values layer the container environment, the user's shell probe,
and `remoteEnv`, in that order. `userEnvProbe` accepts `none`,
`interactiveShell`, `loginShell`, and `loginInteractiveShell`; the default is
`loginInteractiveShell`. A failed user lookup or probe stops the launch before
any hook runs.

The parser refuses `build`, `dockerFile`, `dockerComposeFile`, `features`,
`overrideFeatureInstallOrder`, `service`, `runServices`, `workspaceMount`,
`workspaceFolder`, `initializeCommand`, `runArgs`, `containerUser`,
`overrideCommand`, `appPort`, `privileged`, `capAdd`, `securityOpt`, `init`,
and `hostRequirements`, as well as unknown top-level keys and substitutions in
supported values. It reports `name`, `shutdownAction`,
`portsAttributes`, `otherPortsAttributes`, `waitFor`, `secrets`, and `$schema`
in `ignoredKeys`. Other consumers' customizations are reported there as
`customizations`, including when container-pods settings are also present.
`portsAttributes` and `otherPortsAttributes` only guide an editor's automatic
forwarding, labels and prompts; they do not change declared forwarded ports.

`launchTemplate(driver, template, name)` creates a stopped instance, adds
mounts, proxy devices and environment, applies settings, then starts through
the driver's fence and executes lifecycle stages in order. Nothing runs in the
instance before configuration. Proxy devices become active during start, so
early guest boot code can run before their ports are bound. Failed, unsupported, conflict or missing apply outcomes stop before
start. A configured-only outcome continues: on a stopped instance settings are
stored but not yet observed in effect. Strings run through `/bin/sh -c`; argv
commands pass through a shell `exec`. Named commands within a stage run in parallel; failures
stop later stages, while interruptions are recorded and execution continues.
The result records attempted steps, named hook
exits and the apply result. A failure leaves the instance for the caller.
Hooks run in the remote user's home directory; `workspaceFolder` is refused.
`postStartCommand` and `postAttachCommand` run once during this invocation;
ordinary driver starts do not replay them.

`forwardPorts` accepts TCP ports from 1 through 65535 as integers, or as strings
with a `localhost` or `127.0.0.1` host. Each uses the same port on node and
guest loopback; duplicates and other hosts are refused. If a port is busy, LXD
fails the instance start; the start step records the error and no hooks run.
`appPort` is refused because Docker publishes to the guest network address,
which a loopback proxy cannot reproduce; use `forwardPorts` instead.
The caller retains the instance after the failure.
