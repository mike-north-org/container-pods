/** @see https://man7.org/linux/man-pages/man5/proc.5.html
 * @see https://www.kernel.org/doc/html/latest/filesystems/proc.html */
import { expect, it } from 'vitest';
import {
  parseBootTime,
  parseProcPidStat,
  parseVmStat,
  ReaderFormatError,
} from '../../src/readers.js';

it('parses process identity and start ticks', () => {
  expect(parseProcPidStat('42 (a (b)) S 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 99')).toEqual({
    pid: 42n,
    comm: 'a (b)',
    state: 'S',
    ppid: 1n,
    startTime: 99n,
    userTicks: 0n,
    systemTicks: 0n,
  });
  expect(() => parseProcPidStat('broken')).toThrow(ReaderFormatError);
});
it('parses boot time and vm page counts', () => {
  expect(parseBootTime('btime 123\n')).toBe(123n);
  expect(parseBootTime('cpu 1 2 3 4')).toBeUndefined();
  expect(() => parseBootTime('btime nope')).toThrow(ReaderFormatError);
  expect(
    parseVmStat('Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages active: 2.\n'),
  ).toEqual({ 'Pages active': 8192n });
  expect(() => parseVmStat('bad')).toThrow(ReaderFormatError);
});
