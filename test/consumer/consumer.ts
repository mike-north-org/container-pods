import {
  convergeTemplate,
  type ConvergeBlocker,
  type ConvergeTemplateOptions,
  type TemplateConfiguredKey,
  type TemplateConvergeResult,
  type UserEnvProbe,
} from 'container-pods';
import type {
  ApplyRequest,
  ApplyResult,
  ExecRequest,
  ExecResult,
  GuestFileInstall,
  GuestOutput,
  GuestRunIdentity,
  GuestRunStep,
  GuestSystemdStep,
  GuestUpdateBlocker,
  GuestUpdateOptions,
  GuestUpdateOutcome,
  GuestUpdateResult,
  GuestUpdateStep,
  LxdDriver,
  StreamingExec,
  PodDriver,
  PodInfo,
  PodIPv4Address,
  NodeRuntimeOptions,
  ParsedApplyRequest,
  ParsedApplyResult,
  LxdBootstrapOptions,
  BootstrapOutcome,
  BootstrapStep,
  BootstrapEvidence,
  BootstrapReason,
  LxdCreateOptions,
  TemplateLaunchOptions,
  LxdPendingOperationOptions,
} from 'container-pods';
import { bootstrapLxd } from 'container-pods';
import { LxdOperationObservationError } from 'container-pods';
export const operationOptions: LxdPendingOperationOptions = {
  resourceOrigin: 'https://example.org',
};
export const operationError = new LxdOperationObservationError('read-failed');
export type OperationOptionsArgument = Assert<
  Equal<
    Parameters<ReturnType<typeof createLxdDriver>['pendingOperations']>[1],
    LxdPendingOperationOptions | undefined
  >
>;
// The runtime observes collector streams and does not accept a driver capability.
type AssertNoDriver<T extends false> = T;
type RuntimeHasNoDriver = AssertNoDriver<'driver' extends keyof NodeRuntimeOptions ? true : false>;
type RuntimeHasNoCallback = AssertNoDriver<
  'onEvent' extends keyof NodeRuntimeOptions ? true : false
>;
export const runtimeHasNoDriver: RuntimeHasNoDriver = false;
export const runtimeHasNoCallback: RuntimeHasNoCallback = false;
import { cpuDeltas as rootDeltas, parseVmStat as rootVm } from 'container-pods';
import {
  createLxdDriver,
  launchTemplate,
  parseNodeProfile,
  parseTemplate,
  updateGuest,
} from 'container-pods';
import {
  bareMacosBackground,
  BareAdmissionError,
  BareJournalError,
  BarePythonVersionError,
  BareSettingError,
  BareStorageError,
  BareUnsupportedError,
  createBareLinuxDriver,
  createBareMacosDriver,
  type BareDriver,
  type BareDriverOptions,
} from 'container-pods';
import type {
  ParsedNodeProfile,
  ParsedTemplate,
  PrepareOutcome,
  TemplateLaunchResult,
} from 'container-pods';
import { cpuDeltas as subDeltas, parseVmStat as subVm } from 'container-pods/readers';
import {
  observeProcStat as rootObserve,
  readNodeSources as rootSources,
  readContainerEvidence as rootEvidence,
} from 'container-pods';
import {
  observeProcStat as subObserve,
  readNodeSources as subSources,
  readContainerEvidence as subEvidence,
} from 'container-pods/readers';
import type {
  CpuRowObservation,
  NodeSourceReading,
  ProcPidStat,
  ContainerMarkerEvidence,
  SourceStatus,
} from 'container-pods/readers';
import type {
  CpuRowObservation as RootCpuRowObservation,
  NodeSourceReading as RootNodeSourceReading,
  ProcPidStat as RootProcPidStat,
  ContainerMarkerEvidence as RootContainerMarkerEvidence,
  SourceStatus as RootSourceStatus,
} from 'container-pods';
export type SourceContracts = [
  CpuRowObservation,
  NodeSourceReading,
  ProcPidStat,
  ContainerMarkerEvidence,
  SourceStatus,
];
export const sourceReaders = [
  rootObserve,
  rootSources,
  rootEvidence,
  subObserve,
  subSources,
  subEvidence,
];
import { launchSystemdProcess, observeSystemdProcess } from 'container-pods/process';

export const processFunctions = [launchSystemdProcess, observeSystemdProcess];

/** The public method consumes and returns the branded parser-owned records. */
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type BootstrapArgument = Assert<
  Equal<Parameters<typeof bootstrapLxd>[0], LxdBootstrapOptions>
>;
export type BootstrapReturn = Assert<
  Equal<ReturnType<typeof bootstrapLxd>, Promise<readonly BootstrapOutcome[]>>
>;
export type BootstrapStepName = BootstrapStep;
export type BootstrapEvidenceValue = BootstrapEvidence;
export type BootstrapReasonValue = BootstrapReason;
export type RootSourceContracts = Assert<
  Equal<
    [
      RootCpuRowObservation,
      RootNodeSourceReading,
      RootProcPidStat,
      RootContainerMarkerEvidence,
      RootSourceStatus,
    ],
    SourceContracts
  >
>;
export type UpdaterArguments = Assert<
  Equal<Parameters<typeof updateGuest>, [LxdDriver, string, GuestUpdateOptions]>
>;
export type UpdaterReturn = Assert<
  Equal<ReturnType<typeof updateGuest>, Promise<GuestUpdateResult>>
>;
export type UpdaterSteps = Assert<Equal<GuestUpdateOptions['steps'], readonly GuestUpdateStep[]>>;
export type UpdaterDriver = Assert<Equal<ReturnType<typeof createLxdDriver>, LxdDriver>>;
export type UpdaterOutput = Assert<
  Equal<Parameters<NonNullable<GuestUpdateOptions['onOutput']>>[0], GuestOutput>
>;
export type UpdaterBlockers = Assert<
  Equal<
    Extract<GuestUpdateResult, { status: 'refused' }>['blockers'],
    readonly GuestUpdateBlocker[]
  >
>;
export type UpdaterOutcomes = Assert<
  Equal<Exclude<GuestUpdateResult, { status: 'refused' }>['steps'], readonly GuestUpdateOutcome[]>
>;

/** The packaged API accepts exact file bytes and explicit numeric command credentials. */
export function guestUpdateFromPackage(
  driver: LxdDriver,
  instanceId: string,
  file: GuestFileInstall,
  command: GuestRunStep,
) {
  return updateGuest(driver, 'guest', { expectedInstanceId: instanceId, steps: [file, command] });
}

// @ts-expect-error Standalone runs require explicit numeric credentials.
export const invalidUpdateIdentity: GuestRunStep['as'] = 'template-user';

export const guestReload: GuestSystemdStep = { kind: 'systemd', action: 'daemon-reload' };
export const guestStart: GuestSystemdStep = {
  kind: 'systemd',
  action: 'start',
  unit: 'example.timer',
};
export const invalidLockedAction: Extract<GuestUpdateStep, { kind: 'locked' }>['steps'] = [
  // @ts-expect-error Named systemd actions cannot run inside a file/run lock batch.
  guestReload,
];
export type PrepareArgument = Assert<
  Equal<Parameters<ReturnType<typeof createLxdDriver>['prepare']>[0], ParsedNodeProfile>
>;
export type TemplateArgument = Assert<Equal<Parameters<typeof launchTemplate>[1], ParsedTemplate>>;
export type ConvergeArguments = Assert<
  Equal<
    Parameters<typeof convergeTemplate>,
    [LxdDriver, ParsedTemplate, string, ConvergeTemplateOptions]
  >
>;
export type ConvergeReturn = Assert<
  Equal<ReturnType<typeof convergeTemplate>, Promise<TemplateConvergeResult>>
>;
export type ConvergeSteps = Assert<
  Equal<
    ConvergeTemplateOptions['steps'],
    readonly GuestUpdateStep<GuestRunIdentity | 'template-user'>[]
  >
>;
export type ConvergeProbe = Assert<
  Equal<NonNullable<ConvergeTemplateOptions['templateExecution']>['probeWhenOmitted'], UserEnvProbe>
>;
export type ConvergeConfiguredKeys = Assert<
  Equal<
    Exclude<TemplateConvergeResult, { status: 'refused' }>['configuredKeys'],
    readonly TemplateConfiguredKey[]
  >
>;
/** A dispatched shell probe is observable even when no explicit guest step ran. */
export type ConvergeShellProbeEvidence = Assert<
  Equal<
    Exclude<TemplateConvergeResult, { status: 'refused' }>['shellProbe'],
    { readonly status: 'completed' | 'indeterminate'; readonly dispatches: number } | undefined
  >
>;
export type ConvergeRefusals = Assert<
  Equal<
    Extract<TemplateConvergeResult, { status: 'refused' }>['blockers'],
    readonly ConvergeBlocker[]
  >
>;
export function convergeFromPackage(driver: LxdDriver, template: ParsedTemplate) {
  return convergeTemplate(driver, template, 'example', {
    expectedInstanceId: 'observed-id',
    expectedImageFingerprint: 'a'.repeat(64),
    templateExecution: { userWhenOmitted: 'worker', probeWhenOmitted: 'none' },
    steps: [{ kind: 'run', as: 'template-user', output: 'buffered', argv: ['/bin/pwd'], cwd: '/' }],
  });
}
export type CreateOptionsArgument = Assert<
  Equal<Parameters<ReturnType<typeof createLxdDriver>['create']>[2], LxdCreateOptions | undefined>
>;
export type TemplateOptionsArgument = Assert<
  Equal<Parameters<typeof launchTemplate>[3], TemplateLaunchOptions | undefined>
>;
export type PrepareReturn = Assert<
  Equal<ReturnType<ReturnType<typeof createLxdDriver>['prepare']>, Promise<PrepareOutcome[]>>
>;
export type TemplateReturn = Assert<
  Equal<ReturnType<typeof launchTemplate>, Promise<TemplateLaunchResult>>
>;
export const parsers = [parseNodeProfile, parseTemplate];
export type BareMacosOptions = Assert<
  Equal<Parameters<typeof createBareMacosDriver>[0], BareDriverOptions>
>;
export type BareLinuxOptions = Assert<
  Equal<Parameters<typeof createBareLinuxDriver>[0], BareDriverOptions>
>;
export type BareMacosResult = Assert<Equal<ReturnType<typeof createBareMacosDriver>, BareDriver>>;
export type BareLinuxResult = Assert<Equal<ReturnType<typeof createBareLinuxDriver>, BareDriver>>;
export const bareSetting: 'darwinBackground' = bareMacosBackground;
export type BareNodeExecutable = Assert<Equal<BareDriverOptions['python'], string>>;
export type BareRequiredPython = Assert<
  Equal<Pick<BareDriverOptions, 'python'>, { readonly python: string }>
>;
export type BareNoNodeOption = Assert<Equal<Extract<keyof BareDriverOptions, 'node'>, never>>;
export type ExecByteCapture = Assert<Equal<ExecRequest['captureOutputBytes'], boolean | undefined>>;
export type ExecStdoutBytes = Assert<Equal<ExecResult['stdoutBytes'], Uint8Array | undefined>>;
export type ExecStderrBytes = Assert<Equal<ExecResult['stderrBytes'], Uint8Array | undefined>>;
export type StreamingTransport = Assert<
  Equal<NonNullable<import('container-pods').LxdDriverOptions['streamingExec']>, StreamingExec>
>;
/** Reject type erasure in the packaged method's sink and result. */
type Exact<A, B> = 0 extends 1 & A ? false : Equal<A, B>;
type StreamMethod = ReturnType<typeof createLxdDriver>['execStream'];
type StreamSink = Parameters<StreamMethod>[3];
export type StreamChannel = Assert<Exact<Parameters<StreamSink>[0], 'stdout' | 'stderr'>>;
export type StreamBytes = Assert<Exact<Parameters<StreamSink>[1], Uint8Array>>;
export type StreamResult = Assert<
  Exact<Awaited<ReturnType<StreamMethod>>, Pick<ExecResult, 'exitCode' | 'signal'>>
>;
export type StreamExitCode = Assert<
  Exact<Awaited<ReturnType<StreamMethod>>['exitCode'], ExecResult['exitCode']>
>;
export type StreamSignal = Assert<
  Exact<Awaited<ReturnType<StreamMethod>>['signal'], ExecResult['signal']>
>;
/** Exercise the packaged driver's complete streaming contract. */
export async function streamFromPackage(driver: ReturnType<typeof createLxdDriver>) {
  const result = await driver.execStream(
    'guest',
    ['cat'],
    {
      stdin: new Uint8Array([0, 255]),
      signal: new AbortController().signal,
    },
    async (channel, bytes) => {
      const checkedChannel: 'stdout' | 'stderr' = channel;
      const checkedBytes: Uint8Array = bytes;
      await Promise.resolve([checkedChannel, checkedBytes]);
    },
  );
  const exitCode: number | null = result.exitCode;
  const signal: NodeJS.Signals | null = result.signal;
  return { exitCode, signal };
}
export type BareAdmissionStderr = Assert<Equal<BareAdmissionError['stderr'], string>>;
export const bareErrors = [
  BareAdmissionError,
  BareJournalError,
  BarePythonVersionError,
  BareSettingError,
  BareStorageError,
  BareUnsupportedError,
];
export type ApplyArgument = Assert<Equal<Parameters<PodDriver['apply']>[1], ParsedApplyRequest>>;
export type ApplyReturn = Assert<Equal<ReturnType<PodDriver['apply']>, Promise<ParsedApplyResult>>>;
export type RequiredInstance = Assert<
  Equal<ReturnType<ReturnType<typeof createLxdDriver>['requireInstance']>, Promise<PodInfo>>
>;
export const observedAddress: PodIPv4Address = { address: '192.0.2.1', scope: 'global' };
export type InterfaceObservations = Assert<
  Equal<PodInfo['ipv4ByInterface'], Readonly<Record<string, readonly PodIPv4Address[]>> | undefined>
>;
/** Network observations can be omitted when the provider has no network state. */
export type InterfaceObservationsOptional = Assert<
  Omit<PodInfo, 'ipv4ByInterface'> extends PodInfo ? true : false
>;
export const readers = [rootDeltas, subDeltas, rootVm, subVm];
// @ts-expect-error An arbitrary page count may be absent.
export const page: bigint = subVm('').missing;
declare const delta: ReturnType<typeof rootDeltas>;
// @ts-expect-error An arbitrary CPU may be absent.
export const cpu: readonly bigint[] = delta.perCpu.missing;

export const request: ApplyRequest = { nice: { action: 'clear' }, extensions: {} };
export const result: ApplyResult = {};
// @ts-expect-error Extension lookups may be absent even without unchecked index checking.
export const action: string = request.extensions?.missing.action;
declare const extensions: NonNullable<ApplyRequest['extensions']>;
declare const outcomes: NonNullable<ApplyResult['extensions']>;
// @ts-expect-error Request entries can be absent.
export const entry: NonNullable<NonNullable<ApplyRequest['extensions']>[string]> =
  extensions.missing;
// @ts-expect-error Result entries can be absent.
export const outcome: NonNullable<NonNullable<ApplyResult['extensions']>[string]> =
  outcomes.missing;
// @ts-expect-error Only parseTemplate produces a template.
export const handBuiltTemplate: ParsedTemplate = {
  image: 'image',
  ignoredKeys: [],
  userEnvProbe: 'none',
};
