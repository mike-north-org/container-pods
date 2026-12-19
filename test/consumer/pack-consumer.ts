/** Representative public contracts checked against the installed declarations. */
import { createLocalExec, type Exec } from 'container-pods';
import { podDriverConformance, type ConformanceCase } from 'container-pods/conformance';
import { parseProcStat, type CpuCounter } from 'container-pods/readers';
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
/** The process entry accepts launch options and returns a handle. */
export const launch: (options: SystemdProcessOptions) => Promise<SystemdProcessHandle> =
  launchSystemdProcess;
