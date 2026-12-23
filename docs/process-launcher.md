## Launch-only processes

`container-pods/process` launches a systemd transient service through the
caller's `Exec`. The caller supplies the unit name, execution user, program,
and any settings. Invalid or unsupported settings are refused before launch.
CPU weight must be 1–10000, memory must be positive, and nice must be -20–19.
Pass settings returned by `parseSettings`.

The node needs cgroup v2, systemd 254 or later, and the fixed paths `/bin/sh`,
`/usr/bin/systemd-notify`, and `/usr/bin/env`. The service
verifies each requested value in its own process before running the program;
a mismatch or unreadable value prevents the program from running. A memory limit rounded to a
page boundary fails verification. The verifier sends readiness with a status naming
its invocation. Settings are `enforced` only when a read after launch finds both
the captured invocation ID and the exact verifier status for that ID. Otherwise
they are `configured-only`; for example, the payload may have changed the status
before the read, or an execution condition may have skipped the verifier.
The node's systemd configuration is trusted, like the LXD daemon's. Drop-ins,
including name-prefix and `service.d` drop-ins, can add dependencies such as
`Conflicts=`; choose a unit-name prefix that no drop-in targets.
Control characters, ill-formed Unicode and trailing backslashes in launch data are refused, as is
leading or trailing whitespace in the working directory. Environment keys must
be portable names, and the executable cannot contain `=`. Oversized escaped command lines are refused. Environment entries
are passed in the unit command line after readiness, rather than in its
Environment. Arguments and environment values are visible to node administrators
and can appear in unit status, D-Bus and logs.

The verifier acknowledgement confirms settings were verified and readiness was sent. A drop-in that changes the service type can make launch return before verification, so the report is configured-only. Payload
execution can still fail afterwards; observation may report an exit such as 127,
or unknown if the unit has already been collected.

Observation
reports a running or exited state only for a matching invocation ID; missing
or ambiguous information is unknown. Collected units become unknown. Exit
`code` is the CLD discriminator and `exitStatus` is an exit code or signal;
systemd's `Result` describes the service as a whole. The service is detached from the launch
client. Serialize other lifecycle changes to the same unit during launch:
systemd-run reads the invocation ID after starting the unit, so replacement
can race that read. The library has no operation to stop, signal, restart or reconfigure
it; graceful stop and process-level control are tracked in issue #8.
