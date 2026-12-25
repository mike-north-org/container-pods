/**
 * Neutral node observations. Unavailable fields are omitted and listed as unknowns;
 * strict parsers throw on malformed sources. Integer counters use bigint without precision loss.
 * Readings carry the caller's clock; deltas compare two chosen readings and
 * omits reset or unmatched CPU counters. All node access uses the supplied Exec;
 * a guest-bound Exec observes guest procfs, which can be virtualized. The caller's
 * readNode clock is sampled after the final source read; readNodeSources timestamps
 * CPU receipt separately. A rejected Exec leaves only its source unavailable.
 */
import type { Exec, ExecRequest, ExecResult } from './exec.js';
import { genericAbiMachinePatterns } from './reader-abi.js';

/** A structurally invalid observation. @public */
export class ReaderFormatError extends Error {}
/** CPU ticks in kernel order. Guest ticks are included in user/nice; do not double-count them. @public */
export interface CpuCounter {
  /** Kernel CPU row name, including the aggregate row. */
  readonly name: string;
  /** Cumulative counters in kernel column order. */
  readonly ticks: readonly bigint[];
}
/** Observed memory fields, in bytes. @public */
export type Memory = Readonly<
  Partial<Record<'MemTotal' | 'MemAvailable' | 'SwapTotal' | 'SwapFree', bigint>>
>;
/** One caller-timed node observation. @public */
export interface NodeReading {
  /** Caller clock sampled after the source reads. */
  readonly at: number;
  /** UUID identifying the observed boot, normalized to lowercase; absent when unavailable. */
  readonly bootId?: string;
  /** Parsed CPU counter rows. */
  readonly cpu: readonly CpuCounter[];
  /** Available memory quantities in bytes. */
  readonly memory: Memory;
  /** Source names or expected fields that were unavailable. */
  readonly unknowns: readonly string[];
}
/** Whether a source was fully read, partly read, or could not provide evidence. @public */
export type SourceStatus = 'complete' | 'partial' | 'unavailable';
/** Independent source observations with CPU receipt time in the caller's clock domains. @public */
export interface NodeSourceReading {
  /** CPU rows and the caller's clocks sampled after the CPU command settles. */
  readonly cpu: {
    /** Completeness of the CPU source read. */
    readonly status: SourceStatus;
    /** Caller clocks sampled after the CPU command settled. */
    readonly completedAt: {
      /** Wall clock milliseconds in the caller's clock domain. */
      readonly wallMs: number;
      /** Monotonic nanoseconds in the caller's clock domain. */
      readonly monotonicNs: bigint;
    };
    /** Observed CPU-like rows in source order. */
    readonly rows: readonly CpuRowObservation[];
  };
  /** Memory read independently; malformed data does not erase CPU evidence. */
  readonly memory: {
    /** Read completeness or a structurally invalid source. */
    readonly status: SourceStatus | 'malformed';
    /** Parsed memory quantities when available. */
    readonly values?: Memory;
  };
}
/**
 * Read sources independently, preserving complete records from failed reads.
 * Clock values describe receipt in the caller's clock domain, including transport delay.
 * Explicit cancellation propagates instead of becoming an unavailable source.
 * @public
 */
export async function readNodeSources(
  exec: Exec,
  clocks: {
    /** Caller wall clock sampled after the CPU read. */
    wallClockMs: () => number;
    /** Caller monotonic clock sampled after the CPU read. */
    monotonicClockNs: () => bigint;
    /** Cancellation for the source observations. */
    signal?: AbortSignal;
  },
): Promise<NodeSourceReading> {
  const signal = clocks.signal;
  let completedAt: { wallMs: number; monotonicNs: bigint } | undefined;
  const read = async (path: string): Promise<ExecResult | undefined> => {
    signal?.throwIfAborted();
    let result: ExecResult | undefined;
    try {
      result = await exec({ command: 'cat', args: ['--', path], signal });
    } catch {
      signal?.throwIfAborted();
    }
    if (path === '/proc/stat')
      completedAt = { wallMs: clocks.wallClockMs(), monotonicNs: clocks.monotonicClockNs() };
    signal?.throwIfAborted();
    return result;
  };
  const content = (result: ExecResult | undefined): string =>
    result?.exitCode === 0
      ? result.stdout
      : (result?.stdout ?? '').slice(0, (result?.stdout ?? '').lastIndexOf('\n') + 1);
  const status = (result: ExecResult | undefined): SourceStatus =>
    result?.exitCode === 0 ? 'complete' : content(result) ? 'partial' : 'unavailable';
  const stat = await read('/proc/stat');
  const mem = await read('/proc/meminfo');
  signal?.throwIfAborted();
  if (completedAt === undefined) throw new Error('CPU receipt clock was not sampled');
  let memory: NodeSourceReading['memory'];
  try {
    const state = status(mem);
    memory =
      state === 'unavailable'
        ? { status: state }
        : { status: state, values: parseMeminfo(content(mem)) };
  } catch (error) {
    if (!(error instanceof ReaderFormatError)) throw error;
    const values: Partial<Record<(typeof names)[number], bigint>> = {};
    for (const name of names) {
      const lines = content(mem)
        .split('\n')
        .filter((line) => new RegExp(`^${name}(?=\\s|:|$)`).test(line));
      if (lines.length !== 1) continue;
      try {
        Object.assign(values, parseMeminfo(lines[0] ?? ''));
      } catch (error) {
        if (!(error instanceof ReaderFormatError)) throw error;
      }
    }
    memory = Object.keys(values).length ? { status: 'malformed', values } : { status: 'malformed' };
  }
  return {
    cpu: { status: status(stat), completedAt, rows: observeProcStat(content(stat)) },
    memory,
  };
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
/** Accept only a complete single UUID record, so partial reads cannot imply identity. */
function bootIdentity(result: ExecResult | undefined): string | undefined {
  if (result?.exitCode !== 0) return undefined;
  const match =
    /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\n?(?![\s\S])/i.exec(
      result.stdout,
    );
  return match?.[1]?.toLowerCase();
}
function integer(value: string | undefined, source: string): bigint {
  if (value === undefined || !/^\d+$/.test(value)) throw new ReaderFormatError(`Invalid ${source}`);
  return BigInt(value);
}
/** A CPU-like row, including tokens that cannot be interpreted as counters. @public */
export interface CpuRowObservation {
  /** Source row name, including malformed CPU-like names. */
  readonly name: string;
  /** Kernel column positions are retained even for invalid tokens. */
  readonly counters: readonly (
    | {
        /** Parsed cumulative kernel ticks. */
        readonly ticks: bigint;
      }
    | {
        /** Original token that could not be parsed. */
        readonly invalid: string;
      }
  )[];
  /** Reasons the row may be unsuitable for a delta. */
  readonly issues: readonly ('invalid-name' | 'duplicate-name' | 'short-row' | 'invalid-counter')[];
}
/** Split a CPU source line without changing the positions of its fields. */
function cpuTokens(line: string): [string, ...string[]] {
  const [name = '', ...fields] = line.trim().split(/\s+/);
  return [name, ...fields];
}
/** Preserve CPU-like rows, token positions and duplicate observations in source order. @public */
export function observeProcStat(text: string): readonly CpuRowObservation[] {
  const seen = new Set<string>();
  const rows: CpuRowObservation[] = [];
  for (const line of text.split('\n')) {
    const [name, ...fields] = cpuTokens(line);
    if (!name.startsWith('cpu')) continue;
    const issues: CpuRowObservation['issues'][number][] = [];
    if (!/^cpu(?:\d+)?$/.test(name)) issues.push('invalid-name');
    if (seen.has(name)) issues.push('duplicate-name');
    seen.add(name);
    if (fields.length < 4) issues.push('short-row');
    if (fields.some((field) => !/^\d+$/.test(field))) issues.push('invalid-counter');
    rows.push({
      name,
      counters: fields.map((field) =>
        /^\d+$/.test(field) ? { ticks: BigInt(field) } : { invalid: field },
      ),
      issues,
    });
  }
  return rows;
}
/** Parse CPU rows, retaining independent counters in kernel order. @public */
export function parseProcStat(text: string): readonly CpuCounter[] {
  const result: CpuCounter[] = [];
  const seen = new Set<string>();
  for (const line of text.split('\n')) {
    if (!/^cpu(?:\d+)?(?:\s|$)/.test(line)) continue;
    const [name, ...fields] = cpuTokens(line);
    if (!name || seen.has(name) || fields.length < 4)
      throw new ReaderFormatError('Invalid /proc/stat');
    seen.add(name);
    const ticks = fields.map((field) => integer(field, '/proc/stat'));
    result.push(Object.freeze({ name, ticks: Object.freeze(ticks) }));
  }
  return Object.freeze(result);
}
/** Parse reported memory quantities; absent fields remain absent. @public */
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
/** Process identity and kernel counters in ticks and pages, without conversion. @public */
export interface ProcPidStat {
  /** Process identity in the source procfs namespace. */
  readonly pid: bigint;
  /** Kernel command name, which can contain parentheses and newlines. */
  readonly comm: string;
  /** Kernel process state code. */
  readonly state: string;
  /** Parent process ID. */
  readonly ppid: bigint;
  /** Start time in ticks since boot. */
  readonly startTime: bigint;
  /** User CPU time in ticks. */
  readonly userTicks: bigint;
  /** System CPU time in ticks. */
  readonly systemTicks: bigint;
  /** Signed resident page count, absent when the source ends before that field. */
  readonly rssPages?: bigint;
}
/** Parse process identity and counters; RSS can be absent from truncated input. @public */
export function parseProcPidStat(text: string): ProcPidStat {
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
    userTicks: integer(fields[10], '/proc/pid/stat'),
    systemTicks: integer(fields[11], '/proc/pid/stat'),
    ...(fields[20] === undefined ? {} : { rssPages: signedInteger(fields[20]) }),
  };
}
/** RSS is signed in the kernel record and may be negative. */
function signedInteger(value: string): bigint {
  if (!/^-?\d+$/.test(value)) throw new ReaderFormatError('Invalid /proc/pid/stat');
  return BigInt(value);
}
/** Parse boot time in seconds since the epoch, if present. @public */
export function parseBootTime(text: string): bigint | undefined {
  const rows = text.split('\n').filter((line) => /^btime(?:\s|$)/.test(line));
  if (rows.length === 0) return undefined;
  if (rows.length !== 1 || !/^btime\s+\d+\s*$/.test(rows[0] ?? ''))
    throw new ReaderFormatError('Invalid /proc/stat');
  return integer(rows[0]?.trim().split(/\s+/)[1], '/proc/stat');
}
/** Parse vm_stat page counts as bytes, keyed by their reported names. @public */
export function parseVmStat(text: string): Readonly<Partial<Record<string, bigint>>> {
  const page = /^Mach Virtual Memory Statistics: \(page size of (\d+) bytes\)\s*$/m.exec(
    text.split('\n')[0] ?? '',
  );
  const size = integer(page?.[1], 'vm_stat');
  if (size === 0n) throw new ReaderFormatError('Invalid vm_stat');
  const result: Record<string, bigint> = {};
  for (const line of text.split('\n').slice(1)) {
    if (!line.trim()) continue;
    const row = /^([A-Za-z0-9"-]+(?: [A-Za-z0-9"-]+)*):\s*(\d+)\.\s*$/.exec(line);
    if (!row || !row[1] || Object.hasOwn(result, row[1]))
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
/** Cumulative Mach host CPU state counters, in ticks; counters can wrap. @public */
export interface MacosCpuTicks {
  /** Time attributed to user execution, in Mach ticks. */
  readonly user: bigint;
  /** Time attributed to kernel execution, in Mach ticks. */
  readonly system: bigint;
  /** Idle time, in Mach ticks. */
  readonly idle: bigint;
  /** Time attributed to niced execution, in Mach ticks. */
  readonly nice: bigint;
}

/** Parse the four unsigned Mach HOST_CPU_LOAD_INFO state counters in kernel order. @public */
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

/** A macOS host observation; missing source values are identified in unknowns. @public */
export interface MacosNodeReading {
  /** Caller clock sampled after the source reads. */
  readonly at: number;
  /** UUID identifying the observed boot, normalized to lowercase; absent when unavailable. */
  readonly bootId?: string;
  /** Logical processors reported by the host. */
  readonly logicalCpuCount?: bigint;
  /** Physical memory capacity in bytes. */
  readonly totalMemory?: bigint;
  /** Cumulative host CPU state ticks, when available. */
  readonly cpuTicks?: MacosCpuTicks;
  /** Reported virtual memory page quantities converted to bytes. */
  readonly pages: Readonly<Partial<Record<string, bigint>>>;
  /** Sources or expected fields that were unavailable. */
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
 * The caller clock is sampled after all independent reads.
 * @public
 */
export async function readMacosNode(
  exec: Exec,
  options: {
    /** Absolute path to the selected Python interpreter. */
    python: string;
    /** Caller-supplied observation clock. */
    clock: () => number;
  },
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
  const boot = await observe(exec, {
    command: '/usr/sbin/sysctl',
    args: ['-n', 'kern.bootsessionuuid'],
  });
  const at = options.clock();
  const unknowns: string[] = [];
  const bootId = bootIdentity(boot);
  if (bootId === undefined) unknowns.push('bootId');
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
    ...(bootId === undefined ? {} : { bootId }),
    ...(logicalCpuCount === undefined ? {} : { logicalCpuCount }),
    ...(totalMemory === undefined ? {} : { totalMemory }),
    ...(cpuTicks === undefined ? {} : { cpuTicks }),
    pages,
    unknowns: Object.freeze(unknowns),
  });
}
/** Read Linux sources separately, then sample the caller's clock after the last read. @public */
export async function readNode(
  exec: Exec,
  options: {
    /** Caller-supplied observation clock. */
    clock: () => number;
  },
): Promise<NodeReading> {
  const stat = await observe(exec, { command: 'cat', args: ['--', '/proc/stat'] });
  const mem = await observe(exec, { command: 'cat', args: ['--', '/proc/meminfo'] });
  const boot = await observe(exec, {
    command: 'cat',
    args: ['--', '/proc/sys/kernel/random/boot_id'],
  });
  const at = options.clock();
  const bootId = bootIdentity(boot);
  const complete = (stdout: string, ok: boolean): string =>
    ok ? stdout : stdout.slice(0, stdout.lastIndexOf('\n') + 1);
  const cpu = parseProcStat(complete(stat?.stdout ?? '', stat?.exitCode === 0));
  const memory = parseMeminfo(complete(mem?.stdout ?? '', mem?.exitCode === 0));
  const unknowns = [
    ...(bootId === undefined ? ['bootId'] : []),
    ...(stat?.exitCode === 0 ? [] : ['/proc/stat']),
    ...(mem?.exitCode === 0 ? [] : ['/proc/meminfo']),
    ...(cpu.some((row) => row.name === 'cpu') ? [] : ['cpu']),
    ...names.filter((name) => memory[name] === undefined),
  ];
  return Object.freeze({
    at,
    ...(bootId === undefined ? {} : { bootId }),
    cpu,
    memory,
    unknowns: Object.freeze(unknowns),
  });
}
/** Return raw state deltas; aggregate requires complete CPU sets in both readings. @public */
export function cpuDeltas(
  previous: NodeReading,
  current: NodeReading,
): {
  /** Aggregate delta when the observations are comparable. */
  aggregate?: readonly bigint[];
  /** Comparable per-CPU deltas keyed by source row. */
  perCpu: Readonly<Partial<Record<string, readonly bigint[]>>>;
} {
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
/** Report markers and cgroup lines; sentinel absence requires a successful parent listing. @public */
export async function readContainerMarkers(exec: Exec): Promise<{
  /** Markers observed on the node. */
  markers: readonly string[];
  /** Sources that could not be observed. */
  unknowns: readonly string[];
  /** Observed cgroup lines. */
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

/** Evidence from one source in the selected executor's filesystem and procfs view. @public */
export type ContainerMarkerEvidence =
  | {
      /** File marker mechanism used for this observation. */
      readonly source: 'sentinel' | 'systemd';
      /** Marker path in the executor's filesystem view. */
      readonly path: string;
      /** Whether presence or absence was established. */
      readonly status: 'present' | 'absent' | 'unknown';
      /** Marker contents when the systemd source was read. */
      readonly value?: string;
    }
  | {
      /** Record source in the executor's procfs view. */
      readonly source: 'process-env' | 'cgroup' | 'mountinfo';
      /** Source path in the executor's filesystem view. */
      readonly path: string;
      /** Completeness of the source observation. */
      readonly status: SourceStatus;
      /** Complete records retained from the source. */
      readonly values: readonly string[];
    };

/**
 * Observe marker sources without transferring unrelated environment entries.
 * `environmentPids` selects positive process IDs in the executor's procfs view;
 * PID 1 cgroup is always read. Omit `mountInfoPid` to skip mountinfo, or select
 * `self` for the helper's namespace. Perl with Fcntl is required on the executor
 * for environment filtering and the systemd marker. Unreadable sources are
 * reported separately; a successful empty read is not positive evidence.
 * @public
 */
export async function readContainerEvidence(
  exec: Exec,
  options: {
    /** Positive process IDs whose environments are inspected. */
    readonly environmentPids: readonly bigint[];
    /** Process mount namespace to inspect, or omitted to skip it. */
    readonly mountInfoPid?: 'self' | bigint;
    /** Cancellation for the observation. */
    readonly signal?: AbortSignal;
  },
): Promise<readonly ContainerMarkerEvidence[]> {
  const environmentPids = [...options.environmentPids];
  const mountInfoPid = options.mountInfoPid;
  const signal = options.signal;
  if (
    environmentPids.some((pid) => typeof pid !== 'bigint' || pid <= 0n) ||
    (mountInfoPid !== undefined &&
      mountInfoPid !== 'self' &&
      (typeof mountInfoPid !== 'bigint' || mountInfoPid <= 0n))
  )
    throw new TypeError('Invalid process ID');
  const run = async (request: ExecRequest): Promise<ExecResult | undefined> => {
    signal?.throwIfAborted();
    try {
      const result = await exec({ ...request, signal });
      signal?.throwIfAborted();
      return result;
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
  };
  const evidence: ContainerMarkerEvidence[] = [];
  for (const [path, parent, name] of [
    ['/.dockerenv', '/', '.dockerenv'],
    ['/run/.containerenv', '/run/', '.containerenv'],
    ['/run/systemd/container', '/run/systemd/', 'container'],
  ] as const) {
    const result = await run({
      command: 'find',
      args: [parent, '-mindepth', '1', '-maxdepth', '1', '-name', name, '-print'],
    });
    const status =
      result?.exitCode === 0 && result.stdout === ''
        ? 'absent'
        : result?.exitCode === 0 && result.stdout === `${path}\n`
          ? 'present'
          : 'unknown';
    if (path !== '/run/systemd/container') {
      evidence.push({ source: 'sentinel', path, status });
    } else if (status === 'present') {
      // O_PATH is 010000000 on x86, ARM, RISC-V, s390 and LoongArch Linux.
      // Machine names describe the executor, not the caller. Other ABIs use the
      // readable-directory fallback. Inode checks enforce directories on both paths.
      const value = await run({
        command: 'perl',
        args: [
          '-MFcntl=:DEFAULT',
          '-e',
          `require POSIX; my @uname = POSIX::uname(); my $generic = $^O eq "linux" && $uname[4] =~ /\\A(?:${genericAbiMachinePatterns.join('|')})\\z/; my $flags = $generic ? 010000000 : O_RDONLY | O_NONBLOCK; my @parts = grep { length } split m{/}, $ARGV[0]; my $name = pop @parts; chdir "/" or exit 1; for my $part (@parts) { sysopen(my $d, $part, $flags | O_NOFOLLOW) or exit 1; -d $d or exit 1; chdir $d or exit 1; } sysopen(my $f, $name, O_RDONLY | O_NONBLOCK | O_NOFOLLOW) or exit 1; -f $f or exit 1; while (1) { my $n = sysread($f, my $b, 8192); defined($n) or exit 1; last if $n == 0; print STDOUT $b or exit 1; } close($f) or exit 1; close(STDOUT) or exit 1;`,
          path,
        ],
      });
      evidence.push(
        value?.exitCode === 0
          ? { source: 'systemd', path, status, value: value.stdout }
          : { source: 'systemd', path, status: 'unknown' },
      );
    } else evidence.push({ source: 'systemd', path, status });
  }
  const collect = async (
    source: 'process-env' | 'cgroup' | 'mountinfo',
    path: string,
  ): Promise<void> => {
    const result =
      source === 'process-env'
        ? await run({
            command: 'perl',
            args: [
              '-e',
              'open(my $f, "<", $ARGV[0]) or exit 1; binmode $f; binmode STDOUT; my $b = ""; while (1) { my $n = sysread($f, my $c, 8192); defined($n) or exit 1; last if $n == 0; $b .= $c; while ($b =~ s/\\A([^\\0]*\\0)//s) { my $r = $1; print STDOUT $r or exit 1 if $r =~ /^container=/; } } close($f) or exit 1; close(STDOUT) or exit 1; exit(length($b) ? 1 : 0);',
              path,
            ],
          })
        : await run({ command: 'cat', args: ['--', path] });
    const separator = source === 'process-env' ? '\0' : '\n';
    const raw = result?.stdout ?? '';
    const text = raw.slice(0, raw.lastIndexOf(separator) + 1);
    const records = text === '' ? [] : text.slice(0, -1).split(separator);
    const invalid =
      source === 'process-env' && records.some((line) => !line.startsWith('container='));
    const values = records
      .filter((line) => (source === 'process-env' ? line.startsWith('container=') : line !== ''))
      .map((line) => (source === 'process-env' ? line.slice('container='.length) : line));
    evidence.push({
      source,
      path,
      status:
        result?.exitCode === 0 && text.length === raw.length && !invalid
          ? 'complete'
          : values.length
            ? 'partial'
            : 'unavailable',
      values,
    });
  };
  for (const pid of new Set(environmentPids))
    await collect('process-env', `/proc/${String(pid)}/environ`);
  await collect('cgroup', '/proc/1/cgroup');
  if (mountInfoPid !== undefined)
    await collect('mountinfo', `/proc/${String(mountInfoPid)}/mountinfo`);
  signal?.throwIfAborted();
  return evidence;
}
