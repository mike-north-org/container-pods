/** Representative public contracts checked against the installed declarations. */
import { createLocalExec, type Exec } from 'container-pods';
import { podDriverConformance, type ConformanceCase } from 'container-pods/conformance';
import { parseProcStat, type CpuCounter } from 'container-pods/readers';
import {
  launchSystemdProcess,
  type SystemdProcessOptions,
  type SystemdProcessHandle,
} from 'container-pods/process';

export const exec: () => Exec = createLocalExec;
export const cases: readonly ConformanceCase[] = podDriverConformance;
export const parse: (text: string) => readonly CpuCounter[] = parseProcStat;
export const launch: (options: SystemdProcessOptions) => Promise<SystemdProcessHandle> =
  launchSystemdProcess;
