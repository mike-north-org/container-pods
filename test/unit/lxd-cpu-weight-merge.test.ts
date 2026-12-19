/** Raw LXC edits preserve all unrelated lines and their original separators. */
import { describe, expect, it } from 'vitest';
import { mergeCpuWeight } from '../../src/lxd/cpu-weight-merge.js';

describe('raw LXC CPU weight merge', () => {
  it('preserves mixed separators and places the weight after a quoted reset', () => {
    expect(
      mergeCpuWeight(
        'lxc.cgroup2.cpu.weight = 1\n# boundary\rlxc.cgroup2 = ""\nlxc.cgroup2.cpu.weight = 2',
        500,
      ),
    ).toBe('# boundary\rlxc.cgroup2 = ""\nlxc.cgroup2.cpu.weight = 500');
  });
  it.each(['""', "''"])('places the weight after the quoted reset %s', (value) => {
    const reset = `lxc.cgroup2 = ${value}`;
    expect(
      mergeCpuWeight(`lxc.cgroup2.cpu.weight = 700\n${reset}\nlxc.cgroup2.cpu.weight = 800`, 500),
    ).toBe(`${reset}\nlxc.cgroup2.cpu.weight = 500`);
  });
  it('places the canonical weight after a cgroup v2 reset', () => {
    expect(
      mergeCpuWeight(
        'lxc.cgroup2.cpu.weight = 700\nlxc.cgroup2 =\nlxc.cgroup2.cpu.weight = 800',
        500,
      ),
    ).toBe('lxc.cgroup2 =\nlxc.cgroup2.cpu.weight = 500');
  });
  it('replaces duplicate settings without altering unrelated lines', () => {
    expect(
      mergeCpuWeight('one\r\nlxc.cgroup2.cpu.weight = 2\nthree\nlxc.cgroup2.cpu.weight=3', 500),
    ).toBe('one\r\nlxc.cgroup2.cpu.weight = 500\nthree\n');
  });
  it('appends a setting and clears only the setting', () => {
    expect(mergeCpuWeight('one\ntwo', 100)).toBe('one\ntwo\nlxc.cgroup2.cpu.weight = 100');
    expect(mergeCpuWeight('one\nlxc.cgroup2.cpu.weight = 2\ntwo', undefined)).toBe('one\ntwo');
    expect(mergeCpuWeight('lxc.cgroup2.cpu.weight = 2', undefined)).toBe('');
  });
  it('preserves comments, blank lines, and CRLF bytes while clearing', () => {
    expect(
      mergeCpuWeight(
        '# keep\r\n\r\n  lxc.cgroup2.cpu.weight=12\r\nlxc.uts.name = x\r\n',
        undefined,
      ),
    ).toBe('# keep\r\n\r\nlxc.uts.name = x\r\n');
  });
});
