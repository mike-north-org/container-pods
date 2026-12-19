/** Boot identities are accepted only from complete, UUID-shaped source records. */
import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { Exec } from '../../src/exec.js';
import { readMacosNode, readNode } from '../../src/readers.js';

const linuxId = '01234567-89ab-cdef-0123-456789abcdef';
const macId = 'ABCDEF01-2345-6789-ABCD-EF0123456789';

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
