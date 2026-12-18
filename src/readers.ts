/**
 * Neutral node observations. Unavailable fields are omitted and listed as unknowns;
 * malformed sources throw. Integer counters use bigint without precision loss.
 * Readings carry the caller's clock; utilization compares two chosen readings and
 * omits reset or unmatched CPU counters. All node access uses the supplied Exec.
 */
import type { Exec } from './exec.js';

/** A structurally invalid observation. */
export class ReaderFormatError extends Error {}
/** Independent CPU tick counters in kernel order; guest ticks are excluded. */
export interface CpuCounter {
  readonly name: string;
  readonly ticks: readonly bigint[];
}
/** Observed memory fields, in bytes. */
export type Memory = Readonly<
  Partial<Record<'MemTotal' | 'MemAvailable' | 'SwapTotal' | 'SwapFree', bigint>>
>;
/** One caller-timed node observation. */
export interface NodeReading {
  readonly at: number;
  readonly cpu: readonly CpuCounter[];
  readonly memory: Memory;
  readonly unknowns: readonly string[];
}
const names = ['MemTotal', 'MemAvailable', 'SwapTotal', 'SwapFree'] as const;
function integer(value: string | undefined, source: string): bigint {
  if (value === undefined || !/^\d+$/.test(value)) throw new ReaderFormatError(`Invalid ${source}`);
  return BigInt(value);
}
/** Parse CPU rows, retaining independent counters in kernel order. */
export function parseProcStat(text: string): readonly CpuCounter[] {
  const result: CpuCounter[] = [];
  const seen = new Set<string>();
  for (const line of text.split('\n')) {
    if (!/^cpu(?:\d+)?(?:\s|$)/.test(line)) continue;
    const [name, ...fields] = line.trim().split(/\s+/);
    if (!name || seen.has(name) || fields.length < 4)
      throw new ReaderFormatError('Invalid /proc/stat');
    seen.add(name);
    const ticks = fields.map((field) => integer(field, '/proc/stat')).slice(0, 8);
    result.push(Object.freeze({ name, ticks: Object.freeze(ticks) }));
  }
  return Object.freeze(result);
}
/** Parse reported memory quantities; absent fields remain absent. */
export function parseMeminfo(text: string): Memory {
  const result: Partial<Record<(typeof names)[number], bigint>> = {};
  for (const line of text.split('\n')) {
    const match = /^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s*(.*)$/.exec(line);
    if (!match) continue;
    const name = match[1] as (typeof names)[number];
    const value = /^(\d+)\s+kB\s*$/.exec(match[2] ?? '');
    if (!value || result[name] !== undefined) throw new ReaderFormatError('Invalid /proc/meminfo');
    result[name] = integer(value[1], '/proc/meminfo') * 1024n;
  }
  return Object.freeze(result);
}
/** Parse process identity and start tick, including names containing parentheses. */
export function parseProcPidStat(text: string): {
  pid: bigint;
  comm: string;
  state: string;
  ppid: bigint;
  startTime: bigint;
} {
  const match = /^(\d+) \((.*)\) ([^\s]) (.*)\s*$/.exec(text.trim());
  if (!match) throw new ReaderFormatError('Invalid /proc/pid/stat');
  const fields = (match[4] ?? '').trim().split(/\s+/);
  return {
    pid: integer(match[1], '/proc/pid/stat'),
    comm: match[2] ?? '',
    state: match[3] ?? '',
    ppid: integer(fields[0], '/proc/pid/stat'),
    startTime: integer(fields[18], '/proc/pid/stat'),
  };
}
/** Parse boot time in seconds since the epoch, if present. */
export function parseBootTime(text: string): bigint | undefined {
  const rows = text.split('\n').filter((line) => /^btime(?:\s|$)/.test(line));
  if (rows.length === 0) return undefined;
  if (rows.length !== 1 || !/^btime\s+\d+\s*$/.test(rows[0] ?? ''))
    throw new ReaderFormatError('Invalid /proc/stat');
  return integer(rows[0]?.trim().split(/\s+/)[1], '/proc/stat');
}
/** Parse vm_stat page counts as bytes, keyed by their reported names. */
export function parseVmStat(text: string): Readonly<Record<string, bigint>> {
  const page = /page size of (\d+) bytes/.exec(text);
  const size = integer(page?.[1], 'vm_stat');
  if (size === 0n) throw new ReaderFormatError('Invalid vm_stat');
  const result: Record<string, bigint> = {};
  for (const line of text.split('\n').slice(1)) {
    if (!line.trim()) continue;
    const row = /^([^:]+):\s*(\d+)\.\s*$/.exec(line);
    if (!row || !row[1] || Object.hasOwn(result, row[1]))
      throw new ReaderFormatError('Invalid vm_stat');
    if (!row[1].startsWith('Pages ')) continue;
    result[row[1]] = integer(row[2], 'vm_stat') * size;
  }
  return Object.freeze(result);
}
/** Read Linux counters via one framed command and the caller's clock. */
export async function readNode(exec: Exec, options: { clock: () => number }): Promise<NodeReading> {
  const result = await exec({
    command: 'sh',
    args: [
      '-c',
      "printf 'STAT\\n'; cat /proc/stat 2>/dev/null || printf 'UNAVAILABLE\\n'; printf 'MEM\\n'; cat /proc/meminfo 2>/dev/null || printf 'UNAVAILABLE\\n'; printf 'END\\n'",
    ],
  });
  const at = options.clock();
  const frame = /^STAT\n([\s\S]*?)MEM\n([\s\S]*?)END\n$/.exec(result.stdout);
  if (result.exitCode !== 0 || !frame) throw new ReaderFormatError('Invalid node reading');
  const stat = frame[1] ?? '';
  const mem = frame[2] ?? '';
  const cpu = stat.endsWith('UNAVAILABLE\n') ? Object.freeze([]) : parseProcStat(stat);
  const memory: Memory = mem.endsWith('UNAVAILABLE\n') ? Object.freeze({}) : parseMeminfo(mem);
  const unknowns = [
    ...(cpu.some((row) => row.name === 'cpu') ? [] : ['cpu']),
    ...names.filter((name) => memory[name] === undefined),
  ];
  return Object.freeze({ at, cpu, memory, unknowns: Object.freeze(unknowns) });
}
/** Derive busy fractions only where independent counters are comparable. */
export function utilization(
  previous: NodeReading,
  current: NodeReading,
): { aggregate?: number; perCpu: Readonly<Record<string, number>> } {
  const before = new Map(previous.cpu.map((row) => [row.name, row]));
  const perCpu: Record<string, number> = {};
  let aggregate: number | undefined;
  for (const row of current.cpu) {
    const old = before.get(row.name);
    if (!old || old.ticks.length !== row.ticks.length) continue;
    const delta = row.ticks.map((value, i) => value - (old.ticks[i] ?? value));
    if (delta.some((value) => value < 0n)) continue;
    const total = delta.reduce((a, b) => a + b, 0n);
    if (total === 0n) continue;
    const idle = (delta[3] ?? 0n) + (delta[4] ?? 0n);
    const value = Number(((total - idle) * 1000000000n) / total) / 1000000000;
    if (row.name === 'cpu') aggregate = value;
    else perCpu[row.name] = value;
  }
  return { ...(aggregate === undefined ? {} : { aggregate }), perCpu: Object.freeze(perCpu) };
}
/** Report observed container markers; failed probes remain unknown. */
export async function detectContainer(
  exec: Exec,
): Promise<{ markers: readonly string[]; unknowns: readonly string[]; kind?: string }> {
  const result = await exec({
    command: 'sh',
    args: [
      '-c',
      'for p in /.dockerenv /run/.containerenv; do if [ -e "$p" ]; then printf \'%s\\n\' "$p"; fi; done; for p in /proc/1/environ /proc/1/cgroup; do if [ -r "$p" ]; then printf \'SOURCE %s\\n\' "$p"; cat "$p"; printf \'\\n\'; else printf \'UNKNOWN %s\\n\' "$p"; fi; done',
    ],
  });
  if (result.exitCode !== 0) return { markers: [], unknowns: ['markers'] };
  const markers: string[] = [];
  if (result.stdout.includes('/.dockerenv')) markers.push('/.dockerenv');
  if (result.stdout.includes('/run/.containerenv')) markers.push('/run/.containerenv');
  const env = /(?:^|[\0\n])container=([^\0\n]+)/.exec(result.stdout);
  if (env?.[1]) markers.push(`container=${env[1]}`);
  const cgroupText = result.stdout.split('SOURCE /proc/1/cgroup\n')[1] ?? '';
  const cgroup = /(?:docker|podman|kubepods|lxc)[^\s\0]*/i.exec(cgroupText);
  if (cgroup?.[0]) markers.push(cgroup[0]);
  const unknowns = [...result.stdout.matchAll(/^UNKNOWN (.+)$/gm)].map((match) => match[1] ?? '');
  // A negative existence probe cannot distinguish absence from inaccessible ancestors.
  for (const path of ['/.dockerenv', '/run/.containerenv']) {
    if (!markers.includes(path)) unknowns.push(path);
  }
  const kind = markers.includes('/.dockerenv')
    ? 'docker'
    : markers.includes('/run/.containerenv')
      ? 'podman'
      : env?.[1];
  return { markers, unknowns, ...(kind === undefined ? {} : { kind }) };
}
