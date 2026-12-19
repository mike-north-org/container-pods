/**
 * Neutral node observations. Unavailable fields are omitted and listed as unknowns;
 * malformed sources throw. Integer counters use bigint without precision loss.
 * Readings carry the caller's clock; deltas compare two chosen readings and
 * omits reset or unmatched CPU counters. All node access uses the supplied Exec;
 * a guest-bound Exec observes guest procfs, which can be virtualized. The caller's
 * clock is sampled after the final source read. A rejected Exec leaves only its
 * source unknown; malformed readable data still raises ReaderFormatError.
 */
import type { Exec, ExecRequest, ExecResult } from './exec.js';

/** A structurally invalid observation. */
export class ReaderFormatError extends Error {}
/** CPU ticks in kernel order. Guest ticks are included in user/nice; do not double-count them. */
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
/** A failed command launch leaves this source unknown without affecting other reads. */
async function observe(exec: Exec, request: ExecRequest): Promise<ExecResult | undefined> {
  try {
    return await exec(request);
  } catch {
    return undefined;
  }
}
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
    const ticks = fields.map((field) => integer(field, '/proc/stat'));
    result.push(Object.freeze({ name, ticks: Object.freeze(ticks) }));
  }
  return Object.freeze(result);
}
/** Parse reported memory quantities; absent fields remain absent. */
export function parseMeminfo(text: string): Memory {
  const result: Partial<Record<(typeof names)[number], bigint>> = {};
  for (const line of text.split('\n')) {
    const match = /^(MemTotal|MemAvailable|SwapTotal|SwapFree)(?=\s|:|$)(.*)$/.exec(line);
    if (!match) continue;
    const name = match[1] as (typeof names)[number];
    const value = /^:\s*(\d+)\s+kB\s*$/.exec(match[2] ?? '');
    if (!value || result[name] !== undefined) throw new ReaderFormatError('Invalid /proc/meminfo');
    result[name] = integer(value[1], '/proc/meminfo') * 1024n;
  }
  return Object.freeze(result);
}
/** Parse process identity and start time in clock ticks since boot. */
export function parseProcPidStat(text: string): {
  pid: bigint;
  comm: string;
  state: string;
  ppid: bigint;
  startTime: bigint;
} {
  const match = /^(\d+) \(([\s\S]*)\) ([^\s]) ([\s\S]*)$/.exec(text.trimEnd());
  if (!match) throw new ReaderFormatError('Invalid /proc/pid/stat');
  const suffix = match[4] ?? '';
  const fields = suffix.trim().split(/[ \t]+/);
  if (
    !/^[RSDZTWtXxKWPIN]$/.test(match[3] ?? '') ||
    fields.length < 19 ||
    /[\r\n]/.test(suffix) ||
    fields
      .slice(0, 19)
      .some(
        (value, index) =>
          !((index >= 5 && index <= 11) || index === 18 ? /^\d+$/ : /^-?\d+$/).test(value),
      )
  )
    throw new ReaderFormatError('Invalid /proc/pid/stat');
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
export function parseVmStat(text: string): Readonly<Partial<Record<string, bigint>>> {
  const page = /^Mach Virtual Memory Statistics: \(page size of (\d+) bytes\)\s*$/m.exec(
    text.split('\n')[0] ?? '',
  );
  const size = integer(page?.[1], 'vm_stat');
  if (size === 0n) throw new ReaderFormatError('Invalid vm_stat');
  const result: Record<string, bigint> = {};
  for (const line of text.split('\n').slice(1)) {
    if (!line.trim()) continue;
    const row = /^([^:\s](?:[^:]*[^:\s])?):\s*(\d+)\.\s*$/.exec(line);
    if (!row || !row[1] || /\s{2}|[^\S ]/.test(row[1]) || Object.hasOwn(result, row[1]))
      throw new ReaderFormatError('Invalid vm_stat');
    if (
      !row[1].startsWith('Pages ') &&
      row[1] !== 'File-backed pages' &&
      row[1] !== 'Anonymous pages' &&
      ![
        'Decompressions',
        'Compressions',
        'Pageins',
        'Pageouts',
        'Swapins',
        'Swapouts',
        'Tagged compressions',
        'Tagged decompressions',
      ].includes(row[1])
    )
      continue;
    result[row[1]] = integer(row[2], 'vm_stat') * size;
  }
  return Object.freeze(result);
}
/** Cumulative Mach host CPU state counters, in ticks; counters can wrap. */
export interface MacosCpuTicks {
  readonly user: bigint;
  readonly system: bigint;
  readonly idle: bigint;
  readonly nice: bigint;
}

/** Parse the four unsigned Mach HOST_CPU_LOAD_INFO state counters in kernel order. */
export function parseMacosCpuTicks(text: string): MacosCpuTicks {
  const fields = text.trim().split(/\s+/);
  if (
    fields.length !== 4 ||
    fields.some((field) => !/^\d+$/.test(field) || BigInt(field) > 4294967295n)
  )
    throw new ReaderFormatError('Invalid host CPU ticks');
  return Object.freeze({
    user: integer(fields[0], 'CPU ticks'),
    system: integer(fields[1], 'CPU ticks'),
    idle: integer(fields[2], 'CPU ticks'),
    nice: integer(fields[3], 'CPU ticks'),
  });
}

/** A macOS host observation; missing source values are identified in unknowns. */
export interface MacosNodeReading {
  readonly at: number;
  readonly logicalCpuCount?: bigint;
  readonly totalMemory?: bigint;
  readonly cpuTicks?: MacosCpuTicks;
  readonly pages: Readonly<Partial<Record<string, bigint>>>;
  readonly unknowns: readonly string[];
}

// HOST_CPU_LOAD_INFO returns four natural_t values in CPU_STATE order.
const macosCpuProgram = `import ctypes
lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib')
lib.mach_host_self.restype = ctypes.c_uint
lib.host_statistics.argtypes = [ctypes.c_uint, ctypes.c_int, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_uint)]
values = (ctypes.c_uint * 4)()
count = ctypes.c_uint(4)
result = lib.host_statistics(lib.mach_host_self(), 3, ctypes.cast(values, ctypes.POINTER(ctypes.c_int)), ctypes.byref(count))
if result != 0 or count.value != 4:
    raise RuntimeError('host_statistics failed')
print(*values)
`;

// These vm_stat page counters are the common documented fields; additional
// fields from newer systems are retained under their reported names.
const macosPageNames = [
  'Pages free',
  'Pages active',
  'Pages inactive',
  'Pages speculative',
  'Pages throttled',
  'Pages wired down',
  'Pages purgeable',
  'Pages copy-on-write',
  'Pages zero filled',
  'Pages reactivated',
  'Pages purged',
  'File-backed pages',
  'Anonymous pages',
  'Pages stored in compressor',
  'Pages occupied by compressor',
  'Pages tagged',
  'Pages tagged resident',
  'Pages tagged compressed',
  'Pages tag-storage',
  'Pages tag-storage holding tags',
  'Pages tag-storage free',
  'Pages tag-storage non-tag pageable',
  'Pages tag-storage non-tag wired',
  'Decompressions',
  'Compressions',
  'Pageins',
  'Pageouts',
  'Swapins',
  'Swapouts',
  'Tagged compressions',
  'Tagged decompressions',
] as const;

/**
 * Read macOS capacity and usage through the supplied executor. Stock sysctl and
 * vm_stat report capacity and page counts; caller-supplied Python uses the Mach
 * host_statistics HOST_CPU_LOAD_INFO interface for exact cumulative ticks.
 * The caller clock is sampled after all four independent reads.
 */
export async function readMacosNode(
  exec: Exec,
  options: { python: string; clock: () => number },
): Promise<MacosNodeReading> {
  const cpuCount = await observe(exec, {
    command: '/usr/sbin/sysctl',
    args: ['-n', 'hw.logicalcpu'],
  });
  const memory = await observe(exec, { command: '/usr/sbin/sysctl', args: ['-n', 'hw.memsize'] });
  const cpu = await observe(exec, {
    command: options.python,
    args: ['-I', '-S', '-B', '-c', macosCpuProgram],
  });
  const vm = await observe(exec, { command: '/usr/bin/vm_stat' });
  const at = options.clock();
  const unknowns: string[] = [];
  const scalar = (result: ExecResult | undefined, name: string): bigint | undefined => {
    if (result?.exitCode !== 0) {
      unknowns.push(name);
      return undefined;
    }
    const value = integer(result.stdout.trim(), name);
    if (value === 0n) throw new ReaderFormatError(`Invalid ${name}`);
    return value;
  };
  const logicalCpuCount = scalar(cpuCount, 'logicalCpuCount');
  const totalMemory = scalar(memory, 'totalMemory');
  const cpuTicks = cpu?.exitCode === 0 ? parseMacosCpuTicks(cpu.stdout) : undefined;
  if (cpuTicks === undefined) unknowns.push('cpuTicks');
  const completeVm =
    vm?.exitCode === 0
      ? vm.stdout
      : (vm?.stdout ?? '').slice(0, (vm?.stdout ?? '').lastIndexOf('\n') + 1);
  const pages = vm?.exitCode === 0 || completeVm ? parseVmStat(completeVm) : Object.freeze({});
  if (vm?.exitCode !== 0) unknowns.push('pages');
  for (const name of macosPageNames)
    if (!Object.hasOwn(pages, name)) unknowns.push(`pages.${name}`);
  return Object.freeze({
    at,
    ...(logicalCpuCount === undefined ? {} : { logicalCpuCount }),
    ...(totalMemory === undefined ? {} : { totalMemory }),
    ...(cpuTicks === undefined ? {} : { cpuTicks }),
    pages,
    unknowns: Object.freeze(unknowns),
  });
}
/** Read Linux sources separately, then sample the caller's clock after the last read. */
export async function readNode(exec: Exec, options: { clock: () => number }): Promise<NodeReading> {
  const stat = await observe(exec, { command: 'cat', args: ['--', '/proc/stat'] });
  const mem = await observe(exec, { command: 'cat', args: ['--', '/proc/meminfo'] });
  const at = options.clock();
  const complete = (stdout: string, ok: boolean): string =>
    ok ? stdout : stdout.slice(0, stdout.lastIndexOf('\n') + 1);
  const cpu = parseProcStat(complete(stat?.stdout ?? '', stat?.exitCode === 0));
  const memory = parseMeminfo(complete(mem?.stdout ?? '', mem?.exitCode === 0));
  const unknowns = [
    ...(stat?.exitCode === 0 ? [] : ['/proc/stat']),
    ...(mem?.exitCode === 0 ? [] : ['/proc/meminfo']),
    ...(cpu.some((row) => row.name === 'cpu') ? [] : ['cpu']),
    ...names.filter((name) => memory[name] === undefined),
  ];
  return Object.freeze({ at, cpu, memory, unknowns: Object.freeze(unknowns) });
}
/** Return raw state deltas; aggregate requires complete CPU sets in both readings. */
export function cpuDeltas(
  previous: NodeReading,
  current: NodeReading,
): { aggregate?: readonly bigint[]; perCpu: Readonly<Partial<Record<string, readonly bigint[]>>> } {
  const before = new Map(previous.cpu.map((row) => [row.name, row]));
  const perCpu: Record<string, readonly bigint[]> = {};
  let aggregate: readonly bigint[] | undefined;
  const oldIds = previous.cpu
    .filter((row) => row.name !== 'cpu')
    .map((row) => row.name)
    .sort();
  const newIds = current.cpu
    .filter((row) => row.name !== 'cpu')
    .map((row) => row.name)
    .sort();
  const sameSet = oldIds.length === newIds.length && oldIds.every((id, i) => id === newIds[i]);
  for (const row of current.cpu) {
    if (
      row.name === 'cpu' &&
      (!sameSet ||
        previous.unknowns.includes('/proc/stat') ||
        current.unknowns.includes('/proc/stat'))
    )
      continue;
    const old = before.get(row.name);
    if (!old || old.ticks.length !== row.ticks.length) continue;
    const delta = row.ticks.map((value, i) => value - (old.ticks[i] ?? value));
    if (delta.some((value) => value < 0n)) continue;
    if (row.name === 'cpu') aggregate = Object.freeze(delta);
    else perCpu[row.name] = Object.freeze(delta);
  }
  return { ...(aggregate === undefined ? {} : { aggregate }), perCpu: Object.freeze(perCpu) };
}
/** Report markers and cgroup lines; sentinel absence requires a successful parent listing. */
export async function readContainerMarkers(exec: Exec): Promise<{
  markers: readonly string[];
  unknowns: readonly string[];
  cgroups: readonly string[];
}> {
  const markers: string[] = [];
  const unknowns: string[] = [];
  const cgroups: string[] = [];
  for (const path of ['/.dockerenv', '/run/.containerenv', '/proc/1/environ', '/proc/1/cgroup']) {
    if (path === '/.dockerenv' || path === '/run/.containerenv') {
      const parent = path === '/.dockerenv' ? '/' : '/run/';
      const name = path === '/.dockerenv' ? '.dockerenv' : '.containerenv';
      const result = await observe(exec, {
        command: 'find',
        args: [parent, '-mindepth', '1', '-maxdepth', '1', '-name', name, '-print'],
      });
      if (result?.exitCode === 0 && result.stdout === `${path}\n`) markers.push(path);
      else if (result?.exitCode !== 0 || result.stdout !== '') unknowns.push(path);
      continue;
    }
    const result = await observe(exec, { command: 'cat', args: ['--', path] });
    if (result === undefined) {
      unknowns.push(path);
      continue;
    }
    if (result.exitCode !== 0) unknowns.push(path);
    if (path === '/proc/1/environ') {
      const entries = result.stdout.split('\0');
      if (result.exitCode !== 0) entries.pop();
      for (const entry of entries)
        if (entry.startsWith('container=') && entry.length > 10) markers.push(entry);
    } else {
      const text =
        result.exitCode === 0
          ? result.stdout
          : result.stdout.slice(0, result.stdout.lastIndexOf('\n') + 1);
      for (const line of text.split('\n')) if (line) cgroups.push(line);
    }
  }
  return { markers, unknowns, cgroups };
}
