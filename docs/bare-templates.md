# Bare-host templates

`parseBareTemplate` and `launchBareTemplate` start a [bare pod](bare-drivers.md)
from a subset of [devcontainer.json](https://containers.dev/implementors/json_reference/).
They are a beta outside the 0.1.0 support set.

A template says how to set up a workspace. It does not say where the files come
from: the caller supplies the starting `folder` at launch, so a template cannot
choose which host directory is copied. `image` is refused, because in every
other tool it names a container image.

```ts
import { launchBareTemplate, parseBareTemplate, type BareDriver } from 'container-pods';

declare const driver: BareDriver;

const template = `{
  "name": "web app",
  "remoteEnv": { "NODE_ENV": "development" },
  "userEnvProbe": "loginShell",
  "forwardPorts": [3000],
  "onCreateCommand": "npm ci",
  "postCreateCommand": { "types": "npm run typecheck", "build": "npm run build" },
  "customizations": {
    "container-pods": { "settings": { "nice": { "action": "set", "value": 10 } } }
  }
}`;

const parsed = parseBareTemplate(template);
if (!parsed.ok) throw new Error(parsed.error);
const { steps } = await launchBareTemplate(driver, parsed.value, 'web', {
  folder: '/srv/checkouts/web',
  allowHostCommands: true,
});
```

[`examples/bare-template.ts`](../examples/bare-template.ts) is a complete program
that CI runs from the installed package on Linux and macOS.

## Commands have the host user's full access

A bare pod has no isolation. Lifecycle commands run on the node as the account
behind the driver's executor and can read or change anything that account can,
including its credentials, startup files and other pods. If the template comes from a repository, launching it
runs that repository's code on the host. A plan with commands is refused before
the node is contacted unless the caller passes `allowHostCommands: true`. The
library does not judge whether a template is trustworthy.

A declared `remoteUser` must be the account's name or numeric user ID. The
library cannot switch users, so any other value fails the `user` step after the
pod has started and before any template command or shell startup file runs.

## Launch order

1. Create a stopped pod from `folder`, then apply settings. The whole folder is
   copied, including hidden files. Symlinks stay links, so a command that writes
   through a link pointing outside the folder changes the original file.
2. Start through the driver's fence.
3. If there are commands or a `remoteUser`, look up the account. If there are
   commands, probe its shell unless the mode is `none`.
4. Run the lifecycle stages in order. Each command starts in the pod's workspace.

A command string runs through `/bin/sh -c --` and an array runs directly. Named
commands within a stage run in parallel. A failed command stops later stages.
Exit status 130 or an observed `SIGINT` is recorded and later stages continue. A
command killed by any signal before it writes output is recorded as failed,
because the driver cannot tell whether it started. All stages
run once, during launch; ordinary starts do not repeat `postStartCommand`.

The environment starts with `HOME`, `USER`, `LOGNAME`, `SHELL`, a system `PATH`
and an empty `LC_ALL`, so a locale exported by the account's startup files or `remoteEnv` can
apply. The shell probe is applied over it, then `remoteEnv`. These variables
are not stored: later `driver.exec` calls do not
receive them unless the caller passes them again. The probe runs the account's real startup files. If the template omits
`userEnvProbe`, the caller must supply `probeWhenOmitted`. Probes support `sh`,
`bash`, `dash`, `ash`, `ksh` and `zsh`, and need an `env` that accepts `-0`.
Linux account lookup uses `/usr/bin/getent`. The account needs a passwd entry,
even when the probe mode is `none`.

Commands have no terminal. The library sets no time limit; the driver's executor
controls command lifetime. The caller serializes lifecycle changes. A failure
leaves the pod in place for the caller, and a command whose acknowledgement was
lost is recorded as failed even though it may have run. Recorded steps contain
command output, which can include secrets.

## Supported keys

| Key                                                                                                  | Result              | Meaning on a bare host                                                                                            |
| ---------------------------------------------------------------------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------- |
| The five `onCreate` to `postAttach` commands                                                         | Honoured            | Run once, at launch, as described above.                                                                          |
| `remoteEnv`                                                                                          | Honoured            | Applies to lifecycle commands. Values must be nonempty strings.                                                   |
| `userEnvProbe`                                                                                       | Honoured            | Selects the shell startup files to run.                                                                           |
| `remoteUser`                                                                                         | Honoured as a check | Must be the host account.                                                                                         |
| `forwardPorts`                                                                                       | Honoured            | Pod and node share loopback, so nothing is configured. Ports are not reserved, and pods using the same one clash. |
| `customizations.container-pods.settings`                                                             | Honoured            | `nice`, and `darwinBackground` on macOS. Setting or clearing any other is refused before creation.                |
| `updateRemoteUserUID`                                                                                | Ignored             | There is no second user to align.                                                                                 |
| `name`, `$schema`, `shutdownAction`, `portsAttributes`, `otherPortsAttributes`, `waitFor`, `secrets` | Ignored             | No launch effect. Reported in `ignoredKeys`.                                                                      |
| Other tools' `customizations`                                                                        | Ignored             | Reported by qualified name.                                                                                       |
| `image`, `build`, `dockerFile`, `context`, `dockerComposeFile`, `service`, `runServices`             | Refused             | The caller supplies the folder.                                                                                   |
| `features`, `overrideFeatureInstallOrder`                                                            | Refused             | They would install software on the host.                                                                          |
| `containerEnv`                                                                                       | Refused             | There is no pod-wide environment. Use `remoteEnv` for lifecycle commands.                                         |
| `containerUser`                                                                                      | Refused             | Use `remoteUser` to require an account.                                                                           |
| `mounts`                                                                                             | Refused             | There is no mount namespace.                                                                                      |
| `workspaceMount`, `workspaceFolder`                                                                  | Refused             | The driver copies the folder to a path it chooses.                                                                |
| `initializeCommand`                                                                                  | Refused             | Nothing runs outside the pod.                                                                                     |
| `appPort`                                                                                            | Refused             | Use `forwardPorts`.                                                                                               |
| `runArgs`, `overrideCommand`, `init`, `privileged`, `capAdd`, `securityOpt`                          | Refused             | There is no container.                                                                                            |
| `hostRequirements`                                                                                   | Refused             | Node requirements are not verified.                                                                               |
| Unknown top-level keys and `${...}` substitutions in supported values                                | Refused             | Their effect is unknown.                                                                                          |
