/** Representative public contracts checked against the installed declarations. */
import {
  createDockerDriver,
  parseDockerTemplate,
  type DockerTemplatePlan,
  type DockerHookStep,
  type DockerBuildOptions,
  inspectDockerNode,
  type DockerDriverOptions,
  type DockerDriver,
  type DockerNodeInspection,
  type PodDriver,
  createLocalExec,
  LxdWrongInstanceTypeError,
  type Exec,
} from 'container-pods';
import { podDriverConformance, type ConformanceCase } from 'container-pods/conformance';
import {
  parseProcStat,
  parseMacosCpuTicks,
  readMacosNode,
  type CpuCounter,
  type MacosCpuTicks,
  type MacosNodeReading,
} from 'container-pods/readers';
import {
  launchSystemdProcess,
  type SystemdProcessOptions,
  type SystemdProcessHandle,
} from 'container-pods/process';

/** The root entry provides an execution factory with the documented result. */
export const exec: () => Exec = createLocalExec;
/** The conformance entry exposes its cases with their public type. */
export const cases: readonly ConformanceCase[] = podDriverConformance;
/** The readers entry parses CPU counters from text. */
export const parse: (text: string) => readonly CpuCounter[] = parseProcStat;
/** The public LXD error retains the observed instance type. */
export const actualType: string = new LxdWrongInstanceTypeError('name', 'project', 'container')
  .actualType;
/** The macOS reader parses ticks without requiring a live host. */
export const parseTicks: (text: string) => MacosCpuTicks = parseMacosCpuTicks;
/** The macOS reader returns its documented observation. */
export const readMacos: (
  exec: Exec,
  options: { python: string; clock: () => number },
) => Promise<MacosNodeReading> = readMacosNode;
/** The process entry accepts launch options and returns a handle. */
export const launch: (options: SystemdProcessOptions) => Promise<SystemdProcessHandle> =
  launchSystemdProcess;
/** The installed root supplies every type needed to probe and compose Docker. */
export function dockerConsumer(
  options: DockerDriverOptions,
): [PodDriver, Promise<DockerNodeInspection>] {
  const driver: DockerDriver = createDockerDriver(options);
  return [driver, inspectDockerNode(options)];
}

/** The beta template sequence requires only installed root declarations. */
export async function dockerTemplateConsumer(
  driver: DockerDriver,
  json: string,
  build: DockerBuildOptions,
): Promise<readonly DockerHookStep[]> {
  const parsed = parseDockerTemplate(json);
  if (!parsed.ok) throw Error(parsed.error);
  const plan: DockerTemplatePlan =
    parsed.value.source.kind === 'build'
      ? await driver.buildTemplate(parsed.value, build)
      : parsed.value;
  const { instanceId } = await driver.createTemplate(plan, 'workspace');
  await driver.start('workspace', { expectedInstanceId: instanceId });
  return driver.runTemplateHooks(plan, 'workspace', instanceId);
}
