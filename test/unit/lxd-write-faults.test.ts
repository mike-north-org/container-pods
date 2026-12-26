/** Fail every executor call of every LXD write and compare the report with the backend. */
import { expect, it } from 'vitest';
import type { ExecRequest, ExecResult } from '../../src/exec.js';
import { LxdForceRemovePartialError } from '../../src/lxd-driver.js';
import { PodReplacedError } from '../../src/pod-driver.js';
import {
  isWrite,
  lifecycleWrites,
  lxdWrites,
  runWrite,
  submittedSecret,
} from '../support/lxd-write-operations.js';

const http = (status: string, body: string, exitCode = 0): ExecResult => ({
  exitCode,
  signal: null,
  stdout: `HTTP/1.1 ${status}\r\n\r\n${body}`,
  stderr: submittedSecret,
});
const refusal = JSON.stringify({ type: 'error', error_code: 403, error: submittedSecret });

/** Only the message is fixed; provider detail belongs in providerDiagnostic. */
function expectFixedMessages(error: unknown): void {
  for (let current = error; current instanceof Error; current = current.cause)
    expect(current.message).not.toContain(submittedSecret);
}

it.each(Object.keys(lxdWrites))(
  'reports %s truthfully when any one executor call is lost before or after its effect',
  async (name) => {
    const write = lxdWrites[name];
    if (!write) throw new Error('Unknown write');
    const baseline = await runWrite(write, (request, _call, fake) => fake.exec(request));
    expect(baseline.error).toBeUndefined();
    expect(baseline.calls.some(isWrite)).toBe(true);
    for (let k = 1; k <= baseline.calls.length; k++)
      for (const point of ['before', 'after'] as const) {
        const lost = new Error('connection lost');
        const result = await runWrite(write, async (request, call, fake) => {
          if (call !== k) return fake.exec(request);
          if (point === 'after') await fake.exec(request);
          throw lost;
        });
        const context = `call ${String(k)} ${point}: ${JSON.stringify(result.calls[k - 1])}`;
        const faulted = result.calls[k - 1];
        const writes = result.calls.filter(isWrite);
        // A repeated request would be a second write that the caller did not ask for.
        expect(new Set(writes.map((call) => JSON.stringify(call))).size, context).toBe(
          writes.length,
        );
        if (faulted && isWrite(faulted)) {
          expect(result.calls.slice(k).filter(isWrite), context).toEqual([]);
          // Once the memory change is confirmed, apply reports a lost CPU write in its result.
          if (result.error === undefined)
            expect(result.value, context).toMatchObject({
              memoryMax: { status: 'enforced' },
              cpuWeight: { status: 'failed' },
            });
        }
        if (result.error === undefined) {
          // Only a lost observation can be tolerated, and never at the cost of the write.
          expect(result.after, context).toBe(baseline.after);
          if (result.fake.cpuWeight !== baseline.fake.cpuWeight)
            expect(result.value, context).toMatchObject({
              cpuWeight: { status: expect.stringMatching(/^(configured-only|failed)$/) as unknown },
            });
          continue;
        }
        expect(result.error, context).toMatchObject({
          outcome: writes.length === 0 ? 'not-applied' : 'indeterminate',
        });
        if (writes.length === 0) {
          expect(result.after, context).toBe(result.before);
          expect(result.fake.cpuWeight, context).toBe('100');
        }
      }
  },
);

/** Replies to a write whose effect has already happened. */
const uncertainReplies: Record<string, ExecResult> = {
  'no output': { exitCode: 0, signal: null, stdout: '', stderr: '' },
  'headers cut short': { exitCode: 0, signal: null, stdout: 'HTTP/1.1 200 OK\r\n', stderr: '' },
  'no body': http('200 OK', ''),
  'body cut short': http('200 OK', '{"type":"sy'),
  'null body': http('200 OK', 'null'),
  'error envelope under 200': http('200 OK', refusal),
  'refusal cut short': http('403 Forbidden', refusal.slice(0, -1), 22),
  'refusal for another status': http('409 Conflict', refusal, 22),
  'refusal from a proxy': http('403 Forbidden', '<html></html>', 22),
  'conflict without an envelope': http('412 Precondition Failed', '', 22),
  'server error': http('500 Internal', '{"type":"error","error_code":500,"error":"x"}', 22),
  'transfer failure after a success': http('200 OK', '{"type":"sync"}', 56),
  'client timeout after a success': http('200 OK', '{"type":"sync"}', 28),
  'signal after a success': { ...http('200 OK', '{"type":"sync"}'), signal: 'SIGTERM' },
  'operation in another project': http(
    '202 Accepted',
    '{"type":"async","operation":"/1.0/operations/op?project=other"}',
  ),
};
const waits: Record<string, ExecResult> = {
  failed: http('200 OK', '{"metadata":{"status_code":400,"err":"secret-token"}}'),
  cancelled: http('200 OK', '{"metadata":{"status_code":401}}'),
  'of unknown status': http('200 OK', '{"metadata":{"status_code":999}}'),
  forgotten: http('404 Not Found', '{"type":"error","error_code":404,"error":"not found"}', 22),
  'cut short': http('200 OK', '{"metadata":{"status'),
};
const accepted = http('202 Accepted', '{"type":"async","operation":"/1.0/operations/op"}');

const httpWrites = Object.keys(lxdWrites).filter(
  (name) => !['create', 'launch', 'setMetadata', 'addDiskDevice', 'addTunDevice'].includes(name),
);
const isHttpWrite = (request: ExecRequest) => request.command === 'curl' && isWrite(request);

it.each(httpWrites)(
  'keeps %s indeterminate and stops writing after any unreadable reply',
  async (name) => {
    const write = lxdWrites[name];
    if (!write) throw new Error('Unknown write');
    const baseline = await runWrite(write, (request, _call, fake) => fake.exec(request));
    const total = baseline.calls.filter(isHttpWrite).length;
    const cases = [
      ...Object.entries(uncertainReplies).map(([label, reply]) => ({ label, reply, wait: reply })),
      ...Object.entries(waits).map(([label, wait]) => ({
        label: `operation ${label}`,
        reply: accepted,
        wait,
      })),
    ];
    for (let target = 1; target <= total; target++)
      for (const { label, reply, wait } of cases) {
        let seen = 0;
        const result = await runWrite(write, async (request, _call, fake) => {
          if (request.args?.at(-1)?.includes('/1.0/operations/')) return wait;
          if (!isHttpWrite(request) || ++seen !== target) return fake.exec(request);
          await fake.exec(request);
          return reply;
        });
        const context = `write ${String(target)}: ${label}`;
        expect(result.error, context).toMatchObject({ outcome: 'indeterminate' });
        expect(result.calls.filter(isWrite), context).toHaveLength(target);
        expectFixedMessages(result.error);
      }
  },
);

it.each(httpWrites)(
  'reports a structured refusal of %s as failed only when no earlier write succeeded',
  async (name) => {
    const write = lxdWrites[name];
    if (!write) throw new Error('Unknown write');
    const baseline = await runWrite(write, (request, _call, fake) => fake.exec(request));
    const total = baseline.calls.filter(isHttpWrite).length;
    for (let target = 1; target <= total; target++) {
      let seen = 0;
      const result = await runWrite(write, (request, _call, fake) =>
        isHttpWrite(request) && ++seen === target
          ? Promise.resolve(http('403 Forbidden', refusal, 22))
          : fake.exec(request),
      );
      expect(result.error).toMatchObject({ outcome: target === 1 ? 'failed' : 'indeterminate' });
      expect(result.after === result.before).toBe(target === 1);
      expect(result.calls.filter(isWrite)).toHaveLength(target);
      expectFixedMessages(result.error);
    }
  },
);

it.each(Object.entries(lifecycleWrites))(
  'never sends %s to a replacement that an identity read could have shown',
  async (_name, write) => {
    const isIdentityRead = (request: ExecRequest): boolean =>
      request.command === 'env' &&
      !request.args?.includes('remote') &&
      Boolean(request.args?.includes('list') || request.args?.at(-1)?.includes('/storage-pools/'));
    const baseline = await runWrite(write, (request, _call, fake) => fake.exec(request), true);
    expect(baseline.error).toBeUndefined();
    // Each write follows its own identity read, made after every other instance read.
    const reads = baseline.calls.filter(
      (call) => isWrite(call) || isIdentityRead(call) || call.args?.at(-1)?.includes('/instances/'),
    );
    for (const [index, call] of reads.entries())
      if (isWrite(call)) expect(reads[index - 1]).toSatisfy(isIdentityRead);
    for (let k = 1; k <= baseline.calls.length; k++) {
      // Replacement is observable while an identity read still precedes the next write.
      const rest = baseline.calls.slice(k - 1);
      const nextWrite = rest.findIndex(isWrite);
      if (!rest.slice(0, Math.max(nextWrite, 0)).some(isIdentityRead)) continue;
      let replaced = '';
      const result = await runWrite(
        write,
        (request, call, fake) => {
          if (call === k) {
            fake.replaceIncarnation('pod');
            replaced = fake.snapshot();
          }
          return fake.exec(request);
        },
        true,
      );
      const written = result.calls.slice(0, k - 1).filter(isWrite).length;
      const context = `replaced before call ${String(k)}`;
      expect(result.after, context).toBe(replaced);
      expect(result.calls.filter(isWrite), context).toHaveLength(written);
      expect(result.error, context).toMatchObject({
        outcome: written === 0 ? 'not-applied' : 'indeterminate',
      });
      const cause =
        result.error instanceof LxdForceRemovePartialError ? result.error.cause : result.error;
      expect(cause, context).toBeInstanceOf(PodReplacedError);
      expect(cause, context).toMatchObject({ expectedInstanceId: result.expectedInstanceId });
    }
  },
);
