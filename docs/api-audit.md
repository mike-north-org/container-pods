# API audit

## Surface changes

The collector runtime and wire decoder are tagged `@beta` because their
counterpart is not published as a package. The [Docker provider](docker-driver.md) is separately tagged `@beta` outside the 0.1.0 support set. The other reviewed exports are
tagged `@public` for the documented 0.x contract. No exported names were
renamed. `outcomeOf` was removed from the root because consumers can read
parsed outcomes directly. The wire signature types were added as named beta exports
so their shapes appear in the API report. The existing scoped and ambient LXD
option types and remote template options were also named as public exports for
the same reason. `LxdDriver` now has an explicit interface matching the concrete
implementation, so its methods are recorded directly in the report.
The synthetic C31 mutation-boundary case and its fixture were moved to internal
tests because real provider authors cannot supply those injected failures.
C7 (malformed inventory), C14 (unknown state), C15 (synthetic operation
representations), and C19 (injected stop failure) also moved to internal tests.
Their scenario type and fixture-only fields were removed from the public entry
point because these observations cannot be arranged through a real provider.
C26 and its archive failure fixture moved to internal tests because the partial
write boundary requires injection into the provider's export implementation.

The subpath reports refer to shared `Exec`, settings, and `PodDriver` types
without re-exporting them. Their definitions are reviewed in the root report;
the subpath reports record where those shared types are used.

## Reviewed exports

| Export                             | Entry point      | Tag       | Reason                                                            |
| ---------------------------------- | ---------------- | --------- | ----------------------------------------------------------------- |
| `SystemdProcessOptions`            | `./process`      | `@public` | Caller-selected inputs to service launch.                         |
| `SystemdProcessHandle`             | `./process`      | `@public` | Identifies the launched service and its setting outcomes.         |
| `ProcessLaunchRefusedError`        | `./process`      | `@public` | Distinguishes refusal of service launch.                          |
| `launchSystemdProcess`             | `./process`      | `@public` | Launches a service with observed setting outcomes.                |
| `SystemdProcessObservation`        | `./process`      | `@public` | Represents invocation-scoped observation.                         |
| `observeSystemdProcess`            | `./process`      | `@public` | Observes a service invocation.                                    |
| `createNodeRuntime`                | `.`              | `@beta`   | The collector protocol is not published as a package.             |
| `RuntimeCapacityError`             | `.`              | `@beta`   | Reports a runtime admission bound.                                |
| `RuntimeStoppedError`              | `.`              | `@beta`   | Reports that the runtime has stopped.                             |
| `CollectorConnection`              | `.`              | `@beta`   | Defines the runtime's collector transport.                        |
| `NodeRuntimeOptions`               | `.`              | `@beta`   | Supplies runtime transport and bounds.                            |
| `RegisterCleanup`                  | `.`              | `@beta`   | Registers runtime cancellation cleanup.                           |
| `RuntimeHealth`                    | `.`              | `@beta`   | Reports runtime connection and delivery state.                    |
| `RuntimeEvent`                     | `.`              | `@beta`   | Reports collector protocol events.                                |
| `RuntimeReport`                    | `.`              | `@beta`   | Represents a collector sample.                                    |
| `RuntimeValue`                     | `.`              | `@beta`   | Represents one collector series reading.                          |
| `WireDecoder`                      | `.`              | `@beta`   | Decodes the unpublished collector protocol incrementally.         |
| `decodeRequestLine`                | `.`              | `@beta`   | Decodes an unpublished collector request.                         |
| `decodeStream`                     | `.`              | `@beta`   | Decodes a finite collector stream.                                |
| `ISeries`                          | `.`              | `@beta`   | Describes one collector schema row.                               |
| `Values`                           | `.`              | `@beta`   | Represents exact or absent wire values.                           |
| `IFrame`                           | `.`              | `@beta`   | Represents decoded collector frames.                              |
| `IRequest`                         | `.`              | `@beta`   | Represents a reader cursor.                                       |
| `IPosition`                        | `.`              | `@beta`   | Represents the reader's retained baseline.                        |
| `IOpening`                         | `.`              | `@beta`   | Represents the reader's opening state.                            |
| `IDecodedSample`                   | `.`              | `@beta`   | Represents a decoded sample in schema order.                      |
| `ConformanceFeature`               | `./conformance`  | `@public` | Names capabilities required by cases.                             |
| `ConformanceContext`               | `./conformance`  | `@public` | Supplies a driver and backend fixtures to cases.                  |
| `ConformanceCase`                  | `./conformance`  | `@public` | Defines a runner-independent contract case.                       |
| `conformanceSkipReason`            | `./conformance`  | `@public` | Explains missing case prerequisites.                              |
| `podDriverConformance`             | `./conformance`  | `@public` | Provides reusable driver contract cases.                          |
| `ReaderFormatError`                | `.`, `./readers` | `@public` | Identifies structurally invalid observations.                     |
| `CpuCounter`                       | `.`, `./readers` | `@public` | Represents ordered kernel CPU counters.                           |
| `Memory`                           | `.`, `./readers` | `@public` | Represents available memory quantities.                           |
| `NodeReading`                      | `.`, `./readers` | `@public` | Represents a caller-timed node observation.                       |
| `SourceStatus`                     | `.`, `./readers` | `@public` | Describes completeness of a source read.                          |
| `NodeSourceReading`                | `.`, `./readers` | `@public` | Preserves independent source observations.                        |
| `CpuRowObservation`                | `.`, `./readers` | `@public` | Preserves malformed CPU rows as evidence.                         |
| `ProcPidStat`                      | `.`, `./readers` | `@public` | Represents process identity and counters.                         |
| `ContainerMarkerEvidence`          | `.`, `./readers` | `@public` | Represents evidence from a container marker source.               |
| `MacosCpuTicks`                    | `./readers`      | `@public` | Represents Mach CPU state counters.                               |
| `MacosNodeReading`                 | `./readers`      | `@public` | Represents a macOS host observation.                              |
| `readNodeSources`                  | `.`, `./readers` | `@public` | Reads sources independently with receipt clocks.                  |
| `observeProcStat`                  | `.`, `./readers` | `@public` | Preserves CPU rows and malformed tokens.                          |
| `parseProcStat`                    | `.`, `./readers` | `@public` | Parses kernel CPU counters.                                       |
| `parseMeminfo`                     | `.`, `./readers` | `@public` | Parses reported memory quantities.                                |
| `parseProcPidStat`                 | `.`, `./readers` | `@public` | Parses process identity and counters.                             |
| `parseBootTime`                    | `.`, `./readers` | `@public` | Parses the kernel boot timestamp.                                 |
| `parseVmStat`                      | `.`, `./readers` | `@public` | Parses macOS page quantities.                                     |
| `parseMacosCpuTicks`               | `./readers`      | `@public` | Parses Mach CPU state counters.                                   |
| `readMacosNode`                    | `./readers`      | `@public` | Observes macOS host capacity and usage.                           |
| `readNode`                         | `.`, `./readers` | `@public` | Observes Linux node sources.                                      |
| `cpuDeltas`                        | `.`, `./readers` | `@public` | Computes matched CPU counter deltas.                              |
| `readContainerMarkers`             | `.`, `./readers` | `@public` | Reads marker and cgroup observations.                             |
| `readContainerEvidence`            | `.`, `./readers` | `@public` | Collects source-specific marker evidence.                         |
| `PodDriver`                        | `.`              | `@public` | Defines the shared lifecycle and observation contract.            |
| `PodIdentityOptions`               | `.`              | `@public` | Selects an observed incarnation for lifecycle operations.         |
| `PodStartIdentity`                 | `.`              | `@public` | Identifies the pod presented to a start fence.                    |
| `PodReplacedError`                 | `.`              | `@public` | Reports an incarnation mismatch.                                  |
| `PodStatus`                        | `.`              | `@public` | Normalizes provider lifecycle states.                             |
| `PodIPv4Address`                   | `.`              | `@public` | Represents an address and its reported scope.                     |
| `PodInfo`                          | `.`              | `@public` | Represents an observed pod and its identity.                      |
| `PodSample`                        | `.`              | `@public` | Represents available resource measurements.                       |
| `PodPendingOperations`             | `.`              | `@public` | Records pending operations and skipped evidence.                  |
| `GuestExecOptions`                 | `.`              | `@public` | Supplies input and environment to guest commands.                 |
| `ExecRequest`                      | `.`              | `@public` | Describes a node command and cancellation.                        |
| `ExecResult`                       | `.`              | `@public` | Reports command output and termination.                           |
| `Exec`                             | `.`              | `@public` | Defines the buffered command transport seam.                      |
| `StreamingExec`                    | `.`              | `@public` | Defines the streaming command transport seam.                     |
| `createLocalExec`                  | `.`              | `@public` | Runs buffered commands on the local node.                         |
| `MutationOutcome`                  | `.`              | `@public` | Distinguishes dispatch evidence for recovery.                     |
| `ProviderDiagnosticError`          | `.`              | `@public` | Exposes untrusted provider diagnostics separately.                |
| `MutationError`                    | `.`              | `@public` | Carries a classified mutation failure.                            |
| `isMutationError`                  | `.`              | `@public` | Recognizes classified provider-specific failures.                 |
| `CreationResolution`               | `.`              | `@public` | Describes the result of comparing creation evidence.              |
| `resolveCreation`                  | `.`              | `@public` | Compares caller-selected creation evidence with an observation.   |
| `JsonScalar`                       | `.`              | `@public` | Defines the scalar domain of extension values.                    |
| `Settings`                         | `.`              | `@public` | Describes concrete launch settings.                               |
| `SettingRequest`                   | `.`              | `@public` | Expresses set, clear, and leave actions.                          |
| `SettingResult`                    | `.`              | `@public` | Describes the outcome of a setting change.                        |
| `ApplyRequest`                     | `.`              | `@public` | Groups independent requested setting changes.                     |
| `ApplyResult`                      | `.`              | `@public` | Groups independent setting outcomes.                              |
| `ParsedApplyRequest`               | `.`              | `@public` | Identifies a parser-owned immutable request.                      |
| `ParsedApplyResult`                | `.`              | `@public` | Identifies a parser-owned immutable result.                       |
| `ParseResult`                      | `.`              | `@public` | Represents successful or rejected input parsing.                  |
| `parseSettings`                    | `.`              | `@public` | Validates and detaches concrete settings.                         |
| `parseApplyRequest`                | `.`              | `@public` | Validates and detaches a settings request.                        |
| `parseApplyResult`                 | `.`              | `@public` | Validates and detaches settings outcomes.                         |
| `isApplyResultForRequest`          | `.`              | `@public` | Checks outcomes against requested changes.                        |
| `NodeConfig`                       | `.`              | `@public` | Represents string-valued provider configuration.                  |
| `NodeProject`                      | `.`              | `@public` | Describes a project to prepare.                                   |
| `NodeStoragePool`                  | `.`              | `@public` | Describes a storage pool to prepare.                              |
| `NodeNetwork`                      | `.`              | `@public` | Describes a network to prepare.                                   |
| `NodeLxdProfile`                   | `.`              | `@public` | Describes an LXD profile to prepare.                              |
| `NodeProfile`                      | `.`              | `@public` | Selects resources for preparation.                                |
| `ParsedNodeProfile`                | `.`              | `@public` | Identifies a parser-owned profile.                                |
| `parseNodeProfile`                 | `.`              | `@public` | Validates and detaches a node profile.                            |
| `BareDriverOptions`                | `.`              | `@public` | Supplies node dependencies and the admission fence.               |
| `BareDriver`                       | `.`              | `@public` | Defines bare host-folder operations.                              |
| `BareCreateOptions`                | `.`              | `@public` | Supplies creation metadata for a bare pod.                        |
| `bareMacosBackground`              | `.`              | `@public` | Names the macOS background setting.                               |
| `createBareMacosDriver`            | `.`              | `@public` | Constructs a macOS bare driver.                                   |
| `createBareLinuxDriver`            | `.`              | `@public` | Constructs a Linux bare driver.                                   |
| `BareObservation`                  | `.`              | `@public` | Represents a checked or unknown bare-host requirement.            |
| `BareInspection`                   | `.`              | `@public` | Reports bare-host observations and lifecycle evidence.            |
| `BareInspectOptions`               | `.`              | `@public` | Selects the node and paths to inspect.                            |
| `inspectBareNode`                  | `.`              | `@public` | Inspects a bare host using caller-selected inputs.                |
| `BareQuarantineError`              | `.`              | `@public` | Reports a workspace that could not be restored after observation. |
| `BareDrainRefusedError`            | `.`              | `@public` | Reports that removal could not establish a drained workspace.     |
| `BareExecutorError`                | `.`              | `@public` | Reports missing executor byte fidelity.                           |
| `BarePythonVersionError`           | `.`              | `@public` | Reports an interpreter below the protocol minimum.                |
| `BareLockError`                    | `.`              | `@public` | Reports a lock or ownership failure.                              |
| `BareJournalError`                 | `.`              | `@public` | Reports that journal evidence cannot authorize recovery.          |
| `BareAdmissionError`               | `.`              | `@public` | Reports an admission boundary failure.                            |
| `BareSettingError`                 | `.`              | `@public` | Reports a setting that could not be applied exactly.              |
| `BareUnsupportedError`             | `.`              | `@public` | Reports an unsupported bare operation.                            |
| `BareStorageError`                 | `.`              | `@public` | Reports an import storage mismatch.                               |
| `TemplateMount`                    | `.`              | `@public` | Describes a node-to-container bind mount.                         |
| `TemplateCommand`                  | `.`              | `@public` | Describes commands in a template stage.                           |
| `ParsedTemplate`                   | `.`              | `@public` | Represents validated template effects.                            |
| `parseTemplate`                    | `.`              | `@public` | Parses a template and rejects unsupported effects.                |
| `TemplateDriver`                   | `.`              | `@public` | Defines the operations needed to launch a template.               |
| `TemplateLaunchOptions`            | `.`              | `@public` | Controls stopped template creation.                               |
| `TemplateStep`                     | `.`              | `@public` | Records an attempted launch step.                                 |
| `TemplateLaunchResult`             | `.`              | `@public` | Records the completed launch prefix.                              |
| `launchTemplate`                   | `.`              | `@public` | Materializes a template on an LXD instance.                       |
| `UserEnvProbe`                     | `.`              | `@public` | Selects the guest shell environment probe.                        |
| `ConvergeTemplateOptions`          | `.`              | `@public` | Supplies inputs for template convergence.                         |
| `TemplateConfiguredKey`            | `.`              | `@public` | Names comparable launch configuration.                            |
| `ConvergeBlocker`                  | `.`              | `@public` | Describes evidence that prevented convergence.                    |
| `TemplateConvergeResult`           | `.`              | `@public` | Reports convergence refusal or execution evidence.                |
| `convergeTemplate`                 | `.`              | `@public` | Converges a verified running instance.                            |
| `LxdDriver`                        | `.`              | `@public` | Defines the concrete LXD driver surface.                          |
| `LxdDriverOptions`                 | `.`              | `@public` | Selects LXD connection and dependencies.                          |
| `ScopedLxdDriverOptions`           | `.`              | `@public` | Supplies a scoped LXD destination and dependencies.               |
| `AmbientLxdDriverOptions`          | `.`              | `@public` | Delegates destination selection to the LXD client.                |
| `RemoteOptions`                    | `.`              | `@public` | Describes template guest user and environment selection.          |
| `LxdCreateOptions`                 | `.`              | `@public` | Supplies initial instance configuration.                          |
| `createLxdDriver`                  | `.`              | `@public` | Constructs an LXD driver.                                         |
| `LxdConflictError`                 | `.`              | `@public` | Reports a refused conditional write.                              |
| `LxdForceRemovePartialError`       | `.`              | `@public` | Reports removal failure after a successful stop.                  |
| `LxdCreateIndeterminateError`      | `.`              | `@public` | Reports uncertain instance creation.                              |
| `LxdInstanceNotFoundError`         | `.`              | `@public` | Reports an absent scoped instance.                                |
| `LxdImageNotFoundError`            | `.`              | `@public` | Reports an absent image.                                          |
| `LxdInventoryError`                | `.`              | `@public` | Reports untrustworthy inventory evidence.                         |
| `LxdWrongInstanceTypeError`        | `.`              | `@public` | Distinguishes a non-container instance.                           |
| `LxdAmbientWrongInstanceTypeError` | `.`              | `@public` | Reports a non-container in ambient context.                       |
| `LxdAmbientInstanceNotFoundError`  | `.`              | `@public` | Reports an absent ambient instance.                               |
| `LxdAmbientOperation`              | `.`              | `@public` | Names operations subject to ambient refusal.                      |
| `LxdAmbientUnsupportedReason`      | `.`              | `@public` | Explains an ambient refusal.                                      |
| `LxdAmbientUnsupportedError`       | `.`              | `@public` | Reports refusal before dispatch.                                  |
| `AmbientLxdConnection`             | `.`              | `@public` | Selects client-managed LXD context.                               |
| `LxdPendingOperationOptions`       | `.`              | `@public` | Supplies the trusted operation origin.                            |
| `LxdOperationObservationError`     | `.`              | `@public` | Reports inconclusive operation evidence.                          |
| `UnsupportedLxdVersionError`       | `.`              | `@public` | Reports an unsafe server version for an update.                   |
| `PrepareKind`                      | `.`              | `@public` | Names resource categories in preparation.                         |
| `ImplicitResource`                 | `.`              | `@public` | Identifies a resource created as a consequence.                   |
| `PrepareOutcome`                   | `.`              | `@public` | Describes a resource preparation outcome.                         |
| `LxdBootstrapOptions`              | `.`              | `@public` | Supplies explicit host initialization choices.                    |
| `BootstrapStep`                    | `.`              | `@public` | Names ordered bootstrap stages.                                   |
| `BootstrapEvidence`                | `.`              | `@public` | Describes observed successful-stage evidence.                     |
| `BootstrapPristineDifference`      | `.`              | `@public` | Identifies a redacted initial-state difference.                   |
| `BootstrapReason`                  | `.`              | `@public` | Explains an unconfirmed bootstrap stage.                          |
| `BootstrapOutcome`                 | `.`              | `@public` | Records a bootstrap stage and its uncertainty.                    |
| `bootstrapLxd`                     | `.`              | `@public` | Executes and observes host bootstrap stages.                      |
| `StartRefusedError`                | `.`              | `@public` | Reports a refused start fence.                                    |
| `GuestFileInstall`                 | `.`              | `@public` | Describes a guest file installation.                              |
| `GuestOutput`                      | `.`              | `@public` | Represents output from a guest update step.                       |
| `GuestRunIdentity`                 | `.`              | `@public` | Selects credentials for a guest command.                          |
| `GuestRunStep`                     | `.`              | `@public` | Describes a guest command step.                                   |
| `GuestSystemdStep`                 | `.`              | `@public` | Describes a guest systemd step.                                   |
| `GuestUpdateBlocker`               | `.`              | `@public` | Describes an update preflight refusal.                            |
| `GuestUpdateOptions`               | `.`              | `@public` | Supplies update inputs and identity fence.                        |
| `GuestUpdateOutcome`               | `.`              | `@public` | Describes a guest update step outcome.                            |
| `GuestUpdateResult`                | `.`              | `@public` | Reports the guest update result.                                  |
| `GuestUpdateStep`                  | `.`              | `@public` | Describes an ordered guest update step.                           |
| `updateGuest`                      | `.`              | `@public` | Applies an ordered guest update plan.                             |

## Incarnation fences

The shared `PodDriver` accepts `expectedInstanceId` on lifecycle operations,
but does not expose it on `get`, `exec`, `apply`, `setMetadata`, `samples`,
`pendingOperations`, or `export`. The beta `DockerDriver` accepts
identity options through its shared selection check for lifecycle, lookup,
pending operations, metadata, settings, and samples. Its archive export and
import are unsupported because archive completeness cannot be established.
Callers can set `DockerExecOptions.expectedInstanceId` to require a specific
publication before exec admission. Docker checks the full container ID before
requesting authority and rechecks the selected run under the name lock.
Bare uses
its own identity checks and state transactions for lifecycle operations. LXD
checks identity before lifecycle requests; that check cannot prevent a
replacement between observation and the request, so callers must serialize
lifecycle changes. Ambient LXD refuses identity-required operations.

For bare providers, `get`, `exec`, `apply`, `setMetadata`, `samples`, and
`export` do not accept a caller-selected identity. `pendingOperations` only
validates the name and reports that the provider has no asynchronous operations.
Create, launch, and import select a destination name rather than acting on an
incarnation already observed by the caller.

The desired property is useful, but a shared option alone cannot establish it
for every provider: LXD's check and request are not atomic. Recommend a shared
opt-in fence only when every driver can enforce the promised property; do not
add it as a universal 0.1.0 guarantee today. It is not required in 0.1.0 solely
for caller compatibility: adding an optional field to an existing options
object later is additive for callers. Operations without options would need a
new optional parameter or another signature design. An optional parameter keeps
old callers and implementations compiling, but an older driver may silently
ignore it and return an unchecked result. That is not behavioral compatibility
for a caller relying on the fence. Any future shared fence must provide an
explicit provider capability that callers check, or a new checked entry point;
it must not depend on a silently ignorable option. No shared fence is added in
0.1.0.

## Docker beta exports

All of these names are available from the package root and tagged `@beta`.

| Export                                                                 | Purpose                                                                                   |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `parseDockerTemplate`, `DockerTemplatePlan`                            | Plan Docker effects from JSONC without contacting the node.                               |
| `inspectDockerNode`, `DockerInspectionOptions`, `DockerNodeInspection` | Observe the caller-selected node and daemon without granting authority.                   |
| `createDockerDriver`, `DockerDriverOptions`, `DockerDriver`            | Bind a driver to explicit node, namespace and ownership choices.                          |
| `DockerCreateOptions`, `DockerForceOptions`                            | Publish immutable labels and opt into discarding unresolved registrations on force paths. |
| `DockerBuildOptions`                                                   | Bound a dedicated context and approve its executable dependencies before submission.      |
| `DockerHookStep`                                                       | Identify a lifecycle stage, named member and exit or admission failure.                   |
| `DockerExecOptions`, `DockerExecResult`                                | Select a guest identity and receive Engine-delivered streams.                             |
| `DockerUncertainExecError`                                             | Identify the affected publication and explicitly request unverified partial output.       |
| `DockerInventoryLimitError`, `DockerTransportError`                    | Distinguish oversized inventory from unavailable or invalid receipts.                     |
| `DockerUnsupportedError`, `DockerIndeterminateError`                   | Identify unavailable operations and uncertain metadata publication.                       |
