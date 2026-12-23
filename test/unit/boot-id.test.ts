/** Boot identities are accepted only from complete, UUID-shaped source records. */
import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { Exec, ExecRequest, ExecResult } from '../../src/exec.js';
import { readMacosNode, readNode } from '../../src/readers.js';

const linuxId = '01234567-89ab-cdef-0123-456789abcdef';
const macId = 'ABCDEF01-2345-6789-ABCD-EF0123456789';

/** Provide valid unrelated observations so boot identity is tested independently. */
function otherSource(request: ExecRequest): ExecResult {
  const key = request.args?.at(-1);
  const stdout =
    key === '/proc/stat'
      ? 'cpu 1 2 3 4\n'
      : key === '/proc/meminfo'
        ? ''
        : key === 'hw.logicalcpu' || key === 'hw.memsize'
          ? '8'
          : request.command === '/usr/bin/vm_stat'
            ? 'Mach Virtual Memory Statistics: (page size of 4096 bytes)\n'
            : '1 2 3 4';
  return { exitCode: 0, stdout, stderr: '', signal: null };
}

it.each(['linux', 'macos'] as const)('observes each %s boot identity anew', async (platform) => {
  const first = 'abcdef01-2345-6789-abcd-ef0123456789';
  const next = '12345678-1234-1234-1234-123456789abc';
  const outputs = [first, first.toUpperCase(), next];
  const calls: ExecRequest[] = [];
  const source = platform === 'linux' ? '/proc/sys/kernel/random/boot_id' : 'kern.bootsessionuuid';
  const exec: Exec = (request) => {
    if (request.args?.at(-1) === source) {
      calls.push(request);
      const output = outputs[calls.length - 1];
      if (output === undefined) throw new Error('unexpected boot read');
      return Promise.resolve({
        exitCode: 0,
        stdout: `${output}\n`,
        stderr: '',
        signal: null,
      });
    }
    return Promise.resolve(otherSource(request));
  };
  const read = () =>
    platform === 'linux'
      ? readNode(exec, { clock: () => 0 })
      : readMacosNode(exec, { python: '/python', clock: () => 0 });
  for (const [index, expected] of [first, first, next].entries()) {
    expect((await read()).bootId).toBe(expected);
    expect(calls).toHaveLength(index + 1);
    expect(calls[index]).toEqual(
      platform === 'linux'
        ? { command: 'cat', args: ['--', source] }
        : { command: '/usr/sbin/sysctl', args: ['-n', source] },
    );
  }
});

it.each(['linux', 'macos'] as const)(
  'samples the %s clock after boot source settlement',
  async (platform) => {
    const source =
      platform === 'linux' ? '/proc/sys/kernel/random/boot_id' : 'kern.bootsessionuuid';
    let release!: (result: ExecResult) => void;
    let entered!: () => void;
    const pending = new Promise<ExecResult>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const exec: Exec = (request) => {
      if (request.args?.at(-1) === source) {
        entered();
        return pending;
      }
      return Promise.resolve(otherSource(request));
    };
    let clockCalls = 0;
    const clock = () => {
      clockCalls++;
      return 42;
    };
    const reading =
      platform === 'linux'
        ? readNode(exec, { clock })
        : readMacosNode(exec, { python: '/python', clock });
    await started;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(clockCalls).toBe(0);
    release({ exitCode: 0, stdout: `${linuxId}\n`, stderr: '', signal: null });
    const result = await reading;
    expect(clockCalls).toBe(1);
    expect(result.at).toBe(42);
    expect(result.bootId).toBe(linuxId);
  },
);

it.each(['linux', 'macos'] as const)(
  'reads a %s boot identity and fails closed',
  async (platform) => {
    const id = platform === 'linux' ? linuxId : macId;
    const fixture = readFileSync(
      new URL(`../fixtures/boot-id-${platform}.txt`, import.meta.url),
      'utf8',
    );
    for (const [output, exitCode, expected] of [
      [fixture, 0, id.toLowerCase()],
      ['', 0, undefined],
      [id + '\nextra', 0, undefined],
      [' ' + id, 0, undefined],
      [id + '\n\n', 0, undefined],
      [id, 1, undefined],
    ] as const) {
      const calls: string[] = [];
      const exec: Exec = (request) => {
        const key = request.args?.at(-1) ?? request.command;
        calls.push(key);
        const boot = key === '/proc/sys/kernel/random/boot_id' || key === 'kern.bootsessionuuid';
        const stdout = boot
          ? output
          : key === '/proc/stat'
            ? 'cpu 1 2 3 4\n'
            : key === '/proc/meminfo'
              ? ''
              : key === 'hw.logicalcpu' || key === 'hw.memsize'
                ? '8'
                : request.command === '/usr/bin/vm_stat'
                  ? 'Mach Virtual Memory Statistics: (page size of 4096 bytes)\n'
                  : '1 2 3 4';
        return Promise.resolve({ exitCode: boot ? exitCode : 0, stdout, stderr: '', signal: null });
      };
      const result =
        platform === 'linux'
          ? await readNode(exec, { clock: () => 0 })
          : await readMacosNode(exec, { python: '/python', clock: () => 0 });
      expect(result.bootId).toBe(expected);
      expect(result.unknowns.includes('bootId')).toBe(expected === undefined);
      expect(
        calls.filter(
          (key) => key === '/proc/sys/kernel/random/boot_id' || key === 'kern.bootsessionuuid',
        ),
      ).toHaveLength(1);
    }
  },
);
