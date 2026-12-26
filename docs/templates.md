## Container templates

This page covers LXD. Bare hosts use a separate parser and launcher, described in
[bare-host templates](bare-templates.md).

LXD `launch` and stopped `create` accept optional initial `config` and an
AbortSignal. Configuration is sent with creation, so an instance created even
when the reply is lost has those entries, subject to LXD accepting the request.
Only keys in LXD's `user.` namespace are accepted, and values must be nonempty:
LXD stores these entries verbatim at creation. Keys and values must not contain NUL.
The library's supported settings can be applied through `apply`; other LXD settings
are outside this API. Config strings must be well-formed Unicode. A failed dispatched command raises
`LxdCreateIndeterminateError`: creation may have succeeded. The caller chooses
markers, recovery, retries and cleanup. The executor must provide non-terminal
stdin for these commands and keep stdin out of request diagnostics. Library-created error
messages contain fixed wording and identifiers; `providerDiagnostic` and caller-provided
error causes may contain submitted configuration. Recovery reads
are point-in-time observations, and a mismatched marker does not establish
ownership. Callers relying on a marker must ensure later writers preserve it.
`launchTemplate` accepts `{ create: options }` for the stopped creation step;
structural drivers must provide `createWithOptions` to accept those options.
Cancellation before dispatch prevents creation; later steps retain their
existing behavior.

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
able to resolve that account and initialize its supplementary groups. Callers
can set `remoteUser` and `userEnvProbe` explicitly; the default login-interactive
shell probe can execute the selected account's startup files. Hook execution
requires GNU coreutils 8.28 or newer (`/usr/bin/env` with `--chdir`),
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
exits and the apply result. A failed step carries the mutation `outcome` when one
was established; after an `indeterminate` create the instance may exist, so use
`resolveCreation` before retrying. A missing outcome does not mean the step had no
effect. A failure leaves the instance for the caller.
Hooks run in the remote user's home directory; `workspaceFolder` is refused.
`postStartCommand` and `postAttachCommand` run once during this invocation;
ordinary driver starts do not replay them.

`forwardPorts` accepts TCP ports from 1 through 65535 as integers, or as strings
with a `localhost` or `127.0.0.1` host. Each uses the same port on node and
guest loopback; duplicates and other hosts are refused. If a port is busy, LXD
fails the instance start; the start step records the error and no hooks run.
`appPort` is refused because Docker publishes to the guest network address,
which a loopback proxy cannot reproduce; use `forwardPorts` instead.

### Converge a running template guest

`convergeTemplate(driver, template, name, options)` takes a concrete
`LxdDriver` and a parser-owned template. Supply `expectedInstanceId` from exact
inventory and `expectedImageFingerprint` as the full fingerprint you resolved
for `template.image`. The same project-scoped observation must identify a
running container with the expected instance ID and recorded base image. A
different image requires recreation. The fingerprint identifies the base image
used to create the instance. It says nothing about subsequent filesystem changes.

Convergence checks listed `containerEnv` values and the effective device
configuration of declared binds and forwarded ports. It matches each bind to a
unique effective disk at its guest target and each forwarded port to its launch
device name. The comparison includes inherited config.
Drift requires offline change. Missing or malformed evidence can block the run
as unverified. `configuredKeys` records matching declarations, without claiming
that a mount, connection or running process environment was tested. Unlisted
variables and devices are left alone.

After checking launch configuration and preparing any template execution account,
convergence applies declared settings with the conditional
`apply` path. `enforced` and `configured-only` outcomes let the guest plan
proceed. A conflict, unsupported setting, failed setting or incomplete result
stops guest execution. Acknowledged settings are included in `applyResult` even
if another setting or a guest step fails. A failed or missing settings outcome
is conservatively `indeterminate` because a write may have taken effect. The
signal is checked before starting settings and between phases. An in-progress
settings application uses `apply`'s own observation contract.

Supply `steps` in execution order, using the same file, lock, systemd and run
actions as `updateGuest`. A run can select explicit numeric credentials or
`as: 'template-user'`. Only template-user runs use `remoteUser`,
`userEnvProbe` and `remoteEnv`. Supply `templateExecution.userWhenOmitted` and
`templateExecution.probeWhenOmitted` when those declarations are omitted. Run
environment starts with the environment observed through guest exec. The selected
account supplies `HOME`, `USER`, `LOGNAME` and `SHELL`. Effective instance
environment settings, shell probe output, `remoteEnv` and the run's own `env`
then apply in that order. Every run supplies its own `cwd`, which is checked
under the requested credentials.
All template-user steps share one preflight snapshot of the account and
environment, including steps in locked batches. Use separate convergence calls
when a plan changes the account and later commands need the new identity.

A selected shell probe starts in the account's home and runs its startup files
before settings or explicit steps. Those files can affect the guest. The
caller's signal controls the probe's lifetime. Once a shell command is handed
to the executor, `shellProbe` records how many commands were dispatched and
whether a usable environment was obtained. A missing acknowledgement can leave
guest effects indeterminate. Streaming uses the same awaited `onOutput` sink
and step index paths as `updateGuest`.

```ts
import { convergeTemplate } from 'container-pods';

declare const driver: Parameters<typeof convergeTemplate>[0];
declare const template: Parameters<typeof convergeTemplate>[1];
declare const name: string;
declare const expectedInstanceId: string;
declare const expectedImageFingerprint: string;
declare const signal: AbortSignal;

const result = await convergeTemplate(driver, template, name, {
  expectedInstanceId,
  expectedImageFingerprint,
  steps: [
    { kind: 'run', as: 'template-user', argv: ['/usr/bin/id'], cwd: '/', output: 'buffered' },
  ],
  templateExecution: { userWhenOmitted: 'worker', probeWhenOmitted: 'none' },
  signal,
});
```

A `refused` result has preflight blockers. Execution returns `completed`,
`partial` or `indeterminate` with step outcomes, including skipped actions.
Declared hook keys are reported in `lifecycleOnly`. `ignoredKeys` retains the
parser's ignored keys and includes `updateRemoteUserUID` when supplied. The
caller must serialize lifecycle and configuration
changes and concurrent outer updates. Identity is checked before each write
phase, and a check cannot fence an external replacement. Settings and guest
phases have no shared transaction. The caller owns retries, rollback,
quiescence after uncertainty, and runtime checks for the configured devices.

The caller retains the instance after the failure.
