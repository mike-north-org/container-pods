/** Drive real scoping and exact inventory through fake buffered and streaming transports. */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { Exec, ExecRequest, ExecResult, StreamingExec } from '../../src/exec.js';
import { createLocalExec } from '../../src/exec.js';
import { updateGuest } from '../../src/guest-update.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { guestUpdateLatch } from '../support/guest-update.js';

const id = 'expected-instance';
const running = [
  {
    name: 'guest',
    type: 'container',
    status: 'Running',
    config: { 'volatile.uuid': id },
    expanded_devices: { root: { type: 'disk', path: '/', pool: 'pool' } },
  },
];
const install = {
  kind: 'install-file',
  path: '/etc/example',
  bytes: Uint8Array.of(0, 255),
  mode: 0o640,
  uid: 12,
  gid: 13,
} as const;
const run = {
  kind: 'run',
  argv: ['/bin/cat', 'literal\narg'],
  as: { uid: 12, gid: 13, supplementaryGroups: [14] },
  cwd: '/',
  output: 'buffered',
  stdin: Uint8Array.of(255, 0),
} as const;
const batch = {
  kind: 'locked',
  path: '/run/example.lock',
  createMode: 0o640,
  waitSeconds: 0,
  steps: [install, run, { ...install, path: '/etc/next' }],
} as const;

const result = (stdout: string): ExecResult => ({ stdout, stderr: '', exitCode: 0, signal: null });

it.each([0, -1, Infinity, NaN])(
  'rejects invalid timeout %s before dispatch',
  async (timeoutSeconds) => {
    const { driver, writes } = fixture();
    await expect(
      updateGuest(driver, 'guest', {
        expectedInstanceId: id,
        steps: [{ ...run, timeoutSeconds }],
      }),
    ).rejects.toMatchObject({ cause: expect.any(TypeError) as unknown });
    expect(writes).toHaveLength(0);
  },
);

it.each([-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])(
  'rejects invalid output limit %s before dispatch',
  async (maxOutputBytes) => {
    const { driver, writes } = fixture();
    await expect(
      updateGuest(driver, 'guest', {
        expectedInstanceId: id,
        steps: [{ ...run, maxOutputBytes }],
      }),
    ).rejects.toMatchObject({ cause: expect.any(TypeError) as unknown });
    expect(writes).toHaveLength(0);
  },
);

it('rejects an output limit for streaming before dispatch', async () => {
  const { driver, writes } = fixture();
  await expect(
    updateGuest(driver, 'guest', {
      expectedInstanceId: id,
      steps: [{ ...run, output: 'stream', maxOutputBytes: 0 }],
      onOutput: () => {},
    }),
  ).rejects.toMatchObject({ cause: expect.any(TypeError) as unknown });
  expect(writes).toHaveLength(0);
});

it('sends the selected run limits to the supervisor', async () => {
  const { driver, writes } = fixture({
    write: () => Promise.resolve(result(frames(['result', 0, 'completed', 0, null], ['done']))),
  });
  await updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    steps: [{ ...run, timeoutSeconds: 2.5, maxOutputBytes: 0 }],
  });
  expect(writes).toHaveLength(1);
  expect(body(writes[0] as ExecRequest)).toMatchObject({
    steps: [{ timeoutSeconds: 2.5, maxOutputBytes: 0 }],
  });
  expect(writes[0]?.maxCaptureBytes).toEqual(expect.any(Number));
});

it('retains a transport bound for the largest valid output limit', async () => {
  const { driver, writes } = fixture({
    write: () => Promise.resolve(result(frames(['result', 0, 'completed', 0, null], ['done']))),
  });
  await updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    steps: [{ ...run, maxOutputBytes: Number.MAX_SAFE_INTEGER }],
  });
  expect(writes[0]?.maxCaptureBytes).toBe(Number.MAX_SAFE_INTEGER);
});

it('allows worst-case small output records within the transport bound', async () => {
  const records = Array.from({ length: 5000 }, () => ['stdout', 0, 'eA==']);
  const response = frames(...records, ['result', 0, 'completed', 0, null], ['done']);
  const { driver } = fixture({
    write: (request) => {
      if (
        request.maxCaptureBytes === undefined ||
        Buffer.byteLength(response) > request.maxCaptureBytes
      )
        return Promise.reject(new Error('Command output capture limit exceeded'));
      return Promise.resolve(result(response));
    },
  });
  const outcome = await updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    steps: [{ ...run, maxOutputBytes: 5000 }],
  });
  expect(outcome).toMatchObject({
    status: 'completed',
    steps: [{ result: { stdout: 'x'.repeat(5000) } }],
  });
});

it('does not impose a capture bound on an unlimited buffered step', async () => {
  const { driver, writes } = fixture({
    write: () => Promise.resolve(result(frames(['result', 0, 'completed', 0, null], ['done']))),
  });
  await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [run] });
  expect(writes[0]?.maxCaptureBytes).toBeUndefined();
  expect(writes[0]?.maxStderrBytes).toBe(16_384);
});

it('fails the phase when the guest exceeds the buffered output limit', async () => {
  const { driver } = fixture({
    write: () =>
      Promise.resolve(
        result(frames(['stdout', 0, 'YWJj'], ['result', 0, 'completed', 0, null], ['done'])),
      ),
  });
  const outcome = await updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    steps: [{ ...run, maxOutputBytes: 2 }],
  });
  expect(outcome.status).toBe('indeterminate');
  if (outcome.status === 'refused') throw new Error('unexpected refusal');
  expect(outcome.transportFailures).toHaveLength(1);
});

it('counts both output channels together against the limit', async () => {
  const { driver } = fixture({
    write: () =>
      Promise.resolve(
        result(
          frames(
            ['stdout', 0, 'YWI='],
            ['stderr', 0, 'Yw=='],
            ['result', 0, 'completed', 0, null],
            ['done'],
          ),
        ),
      ),
  });
  const outcome = await updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    steps: [{ ...run, maxOutputBytes: 2 }],
  });
  expect(outcome.status).toBe('indeterminate');
});

it('returns truncated output with its actual nonzero exit code', async () => {
  const { driver } = fixture({
    write: () =>
      Promise.resolve(
        result(frames(['stdout', 0, 'YWJj'], ['result', 0, 'failed', 7, null, true], ['done'])),
      ),
  });
  const outcome = await updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    steps: [{ ...run, maxOutputBytes: 3 }],
  });
  expect(outcome).toMatchObject({
    status: 'partial',
    steps: [{ status: 'failed', outputTruncated: true, result: { exitCode: 7, stdout: 'abc' } }],
  });
});

it('rejects a truncation claim for an unlimited command', async () => {
  const { driver } = fixture({
    write: () =>
      Promise.resolve(result(frames(['result', 0, 'completed', 0, null, true], ['done']))),
  });
  const outcome = await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [run] });
  expect(outcome.status).toBe('indeterminate');
});

it('reports a timed-out step and skips later steps after lock release', async () => {
  const { driver } = fixture({
    write: () =>
      Promise.resolve(
        result(frames(['result', 0, 'indeterminate', 'Guest step time limit expired'], ['done'])),
      ),
  });
  const outcome = await updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    steps: [{ ...batch, steps: [{ ...run, timeoutSeconds: 1 }, run] }],
  });
  expect(outcome).toMatchObject({
    status: 'indeterminate',
    steps: [
      { step: [0, 0], status: 'indeterminate', reason: 'Guest step time limit expired' },
      { step: [0, 1], status: 'skipped' },
    ],
  });
});

it('rejects a timeout acknowledgement for a step without a time limit', async () => {
  const { driver } = fixture({
    write: () =>
      Promise.resolve(
        result(frames(['result', 0, 'indeterminate', 'Guest step time limit expired'], ['done'])),
      ),
  });
  const outcome = await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [run] });
  if (outcome.status === 'refused') throw new Error('unexpected refusal');
  expect(outcome.transportFailures).toHaveLength(1);
});

it.each(['buffered', 'stream'] as const)(
  'reports exactly one transport record for each incomplete %s phase',
  async (mode) => {
    for (const receipts of ['none', 'partial', 'all', 'terminal'] as const) {
      for (const termination of [
        'success',
        'missing-done',
        'nonzero',
        'signal',
        'rejection',
      ] as const) {
        const records: unknown[][] =
          receipts === 'none'
            ? []
            : receipts === 'terminal'
              ? [['lock', 'lock-busy']]
              : receipts === 'partial'
                ? [['result', 0, 'changed']]
                : [
                    ['result', 0, 'changed'],
                    mode === 'stream'
                      ? ['result', 1, 'completed', 0, null]
                      : ['result', 1, 'changed'],
                  ];
        if (termination !== 'missing-done') records.push(['done']);
        const framed = frames(...records);
        const cause = new Error('connection lost');
        const exitCode = termination === 'nonzero' ? 1 : termination === 'signal' ? null : 0;
        const signal = termination === 'signal' ? ('SIGTERM' as const) : null;
        const { driver } = fixture({
          write: () =>
            termination === 'rejection'
              ? Promise.reject(cause)
              : Promise.resolve({
                  ...result(framed),
                  exitCode,
                  signal,
                  stderr: 'client diagnostic',
                }),
          stream: async (_request, sink) => {
            await sink('stderr', Buffer.from('client diagnostic'));
            await sink('stdout', Buffer.from(framed));
            if (termination === 'rejection') throw cause;
            return { exitCode, signal };
          },
        });
        const steps = [
          {
            ...batch,
            steps:
              mode === 'stream'
                ? [install, { ...run, output: 'stream' as const }]
                : [install, install],
          },
        ];
        const outcome = await updateGuest(driver, 'guest', {
          expectedInstanceId: id,
          steps,
          onOutput: () => {},
        });
        if (outcome.status === 'refused') throw new Error('unexpected refusal');
        const complete =
          termination === 'success' && (receipts === 'all' || receipts === 'terminal');
        expect(outcome.transportFailures ?? [], `${mode}/${receipts}/${termination}`).toHaveLength(
          complete ? 0 : 1,
        );
        if (!complete) {
          expect(outcome.status).toBe('indeterminate');
          const returned = outcome.transportFailures?.[0];
          const unreturned =
            termination === 'rejection' ||
            (mode === 'stream' &&
              (receipts === 'none' || receipts === 'partial') &&
              termination !== 'missing-done');
          expect(returned).toMatchObject({
            phase: 0,
            providerDiagnostic: {
              exitCode: unreturned ? null : exitCode,
              signal: unreturned ? null : signal,
              stderr: termination === 'rejection' && mode === 'buffered' ? '' : 'client diagnostic',
            },
          });
          if (
            termination === 'rejection' &&
            (mode === 'buffered' || receipts === 'all' || receipts === 'terminal')
          )
            expect(returned?.cause).toBe(cause);
        }
      }
    }
  },
);

it('retains transport failure after a lock refusal without done', async () => {
  const { driver } = fixture({
    write: () =>
      Promise.resolve({
        ...result(frames(['lock', 'lock-busy'])),
        exitCode: 1,
        stderr: 'client diagnostic',
      }),
  });
  const outcome = await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [batch] });
  expect(outcome.status).toBe('indeterminate');
  if (outcome.status === 'refused') throw new Error('unexpected refusal');
  expect(outcome.steps[0]).toMatchObject({ status: 'lock-busy' });
  expect(outcome.transportFailures).toHaveLength(1);
  expect(outcome.transportFailures?.[0]).toMatchObject({
    phase: 0,
    providerDiagnostic: { exitCode: 1, signal: null, stderr: 'client diagnostic' },
  });
});

it('retains buffered termination when frame parsing fails', async () => {
  const { driver } = fixture({
    write: () =>
      Promise.resolve({
        ...result('invalid'),
        exitCode: null,
        signal: 'SIGTERM',
        stderr: 'client diagnostic',
      }),
  });
  const outcome = await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [install] });
  expect(outcome.status).toBe('indeterminate');
  if (outcome.status === 'refused') throw new Error('unexpected refusal');
  expect(outcome.transportFailures).toHaveLength(1);
  expect(outcome.transportFailures?.[0]).toMatchObject({
    phase: 0,
    providerDiagnostic: { exitCode: null, signal: 'SIGTERM', stderr: 'client diagnostic' },
  });
});

it.each(['buffered', 'stream'] as const)(
  'retains a failed %s transport after the last unlocked receipt without done',
  async (mode) => {
    const framed =
      mode === 'buffered'
        ? frames(['result', 0, 'changed'])
        : frames(['result', 0, 'completed', 0, null]);
    const { driver } = fixture({
      write: () => Promise.resolve({ ...result(framed), exitCode: 1, stderr: 'connection lost' }),
      stream: async (_request, sink) => {
        await sink('stdout', Buffer.from(framed));
        await sink('stderr', Buffer.from('connection lost'));
        return { ...result(''), exitCode: 1 };
      },
    });
    const outcome = await updateGuest(driver, 'guest', {
      expectedInstanceId: id,
      steps: mode === 'buffered' ? [install] : [{ ...run, output: 'stream' }],
      onOutput: () => {},
    });
    expect(outcome.status).toBe('indeterminate');
    if (outcome.status === 'refused') throw new Error('unexpected refusal');
    expect(outcome.steps).toEqual([
      { step: [0], status: mode === 'buffered' ? 'changed' : 'completed' },
    ]);
    expect(outcome.transportFailures?.[0]).toMatchObject({
      phase: 0,
      providerDiagnostic: { stderr: 'connection lost', exitCode: 1, signal: null },
    });
  },
);

it('keeps failed guest transport diagnostics separate from fixed outcome wording', async () => {
  const sentinel = 'guest-provider-sentinel';
  const { driver } = fixture({
    write: () => Promise.resolve({ ...result(''), exitCode: 1, stderr: sentinel }),
  });
  const outcome = await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [install] });
  expect(outcome.status).toBe('indeterminate');
  if (outcome.status === 'refused') throw new Error('unexpected refusal');
  expect(outcome.steps[0]).toMatchObject({
    reason: 'Guest update acknowledgement was lost',
    providerDiagnostic: sentinel,
  });
});

it('retains streaming stderr and the original rejection after acknowledgement', async () => {
  const cause = new Error('client interrupted');
  const { driver } = fixture({
    stream: async (_request, sink) => {
      await sink(
        'stdout',
        Buffer.from(
          frames(['result', 0, 'changed'], ['result', 1, 'completed', 0, null], ['done']),
        ),
      );
      await sink('stderr', Buffer.from('LXD connection closed by peer'));
      throw cause;
    },
  });
  const outcome = await updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    steps: [{ ...batch, steps: [install, { ...run, output: 'stream' }] }],
    onOutput: () => {},
  });
  expect(outcome.status).toBe('indeterminate');
  if (outcome.status === 'refused') throw new Error('unexpected refusal');
  expect(outcome.steps).toEqual([
    { step: [0, 0], status: 'changed' },
    { step: [0, 1], status: 'completed' },
  ]);
  expect(outcome.transportFailures).toHaveLength(1);
  expect(outcome.transportFailures?.[0]).toMatchObject({
    phase: 0,
    reason: 'Guest phase completion was not confirmed',
    providerDiagnostic: { exitCode: null, signal: null, stderr: 'LXD connection closed by peer' },
  });
  expect(outcome.transportFailures?.[0]?.cause).toBe(cause);
});

it.each(['buffered', 'stream'] as const)(
  'retains a failed %s transport after done',
  async (mode) => {
    const diagnostic = 'client failed after done';
    const framed =
      mode === 'stream'
        ? frames(['result', 0, 'changed'], ['result', 1, 'completed', 0, null], ['done'])
        : frames(['result', 0, 'changed'], ['done']);
    const { driver } = fixture({
      write: () => Promise.resolve({ ...result(framed), exitCode: 1, stderr: diagnostic }),
      stream: async (_request, sink) => {
        await sink('stdout', Buffer.from(framed));
        await sink('stderr', Buffer.from(diagnostic));
        return { ...result(''), exitCode: 1 };
      },
    });
    const steps =
      mode === 'stream'
        ? [{ ...batch, steps: [install, { ...run, output: 'stream' as const }] }]
        : [install];
    const outcome = await updateGuest(driver, 'guest', {
      expectedInstanceId: id,
      steps,
      onOutput: () => {},
    });
    expect(outcome.status).toBe('indeterminate');
    if (outcome.status === 'refused') throw new Error('unexpected refusal');
    expect(outcome.steps).toEqual(
      mode === 'stream'
        ? [
            { step: [0, 0], status: 'changed' },
            { step: [0, 1], status: 'completed' },
          ]
        : [{ step: [0], status: 'changed' }],
    );
    expect(outcome.transportFailures).toEqual([
      {
        phase: 0,
        reason: 'Guest phase completion was not confirmed',
        providerDiagnostic: { stderr: diagnostic, exitCode: 1, signal: null },
        cause: expect.objectContaining({
          message: 'Guest client failed',
          providerDiagnostic: { stderr: diagnostic, exitCode: 1, signal: null },
        }) as Error,
      },
    ]);
  },
);

it('preserves the executor diagnostic when a guest update reply is lost', async () => {
  const { driver } = fixture({ write: () => Promise.reject(new Error('transport disconnected')) });
  const outcome = await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [install] });
  expect(outcome).toMatchObject({
    status: 'indeterminate',
    steps: [
      {
        status: 'indeterminate',
        reason: 'Guest update acknowledgement was lost',
        cause: expect.objectContaining({ message: 'transport disconnected' }) as Error,
      },
    ],
  });
});

it('retains an uninspectable rejection when a guest update is cancelled after dispatch', async () => {
  const controller = new AbortController();
  const cause: unknown = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('inspection failed');
      },
    },
  );
  const { driver } = fixture({
    write: () => {
      controller.abort();
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      return Promise.reject(cause);
    },
  });
  const outcome = await updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    steps: [install],
    signal: controller.signal,
  });
  expect(outcome.status).toBe('indeterminate');
  if (outcome.status !== 'indeterminate') throw new Error('Expected indeterminate outcome');
  const step = outcome.steps[0];
  if (step?.status !== 'indeterminate') throw new Error('Expected indeterminate step');
  expect(step.cause === cause).toBe(true);
});
const frames = (...rows: readonly unknown[][]): string =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join('');

/** Inspect only the protocol input so tests are independent of the embedded Python source. */
function body(request: ExecRequest): unknown {
  return JSON.parse(Buffer.from(request.stdin ?? []).toString('utf8')) as unknown;
}

function fixture(
  options: {
    read?: (index: number) => unknown;
    write?: Exec;
    stream?: StreamingExec;
    probe?: Exec;
  } = {},
) {
  const calls: ExecRequest[] = [];
  const writes: ExecRequest[] = [];
  const probes: ExecRequest[] = [];
  let lookup = 0;
  let lastRows: unknown;
  let bracket = false;
  const driver = createLxdDriver({
    project: 'example',
    canStart: () => {
      throw new Error('Guest updates must not start instances');
    },
    exec: async (request) => {
      if (request.args?.[2] === 'remote') return result('local\n');
      calls.push(request);
      if (request.args?.[2] === 'query') {
        const rows = lastRows as { config?: Record<string, string> }[];
        bracket = !bracket;
        return result(
          JSON.stringify({ config: { 'volatile.uuid': rows[0]?.config?.['volatile.uuid'] } }),
        );
      }
      if (request.args?.[4] === 'list') {
        if (!bracket) lastRows = options.read?.(lookup++) ?? running;
        return result(JSON.stringify(lastRows));
      }
      if (JSON.stringify(body(request)).includes('"probe":true')) {
        probes.push(request);
        return options.probe ? options.probe(request) : result('container-pods-guest-update/1\n');
      }
      writes.push(request);
      return options.write
        ? options.write(request)
        : result(frames(['result', 0, 'changed'], ['done']));
    },
    ...(options.stream ? { streamingExec: options.stream } : {}),
  });
  return { driver, calls, writes, probes };
}

it('documents both identity selections on the public run property', () => {
  const source = readFileSync(new URL('../../src/guest-update.ts', import.meta.url), 'utf8');
  const property = source.indexOf('readonly as: Identity;');
  const doc = source.slice(source.lastIndexOf('/**', property), property);
  expect(doc).toContain('numeric');
  expect(doc).toContain('supplementary');
  expect(doc).toContain('template-user');
  expect(doc).toContain('convergeTemplate');
});

it.each([
  ['not-found', []],
  ['wrong-type', [{ name: 'guest', type: 'virtual-machine' }]],
  ['uncertain-observation', [...running, ...running]],
  ['uncertain-observation', [{ ...running[0], config: {} }]],
  ['wrong-instance', [{ ...running[0], config: { 'volatile.uuid': 'replacement' } }]],
  ['not-running', [{ ...running[0], status: 'Frozen' }]],
])('refuses %s before executing any guest command', async (kind, rows) => {
  const { driver, calls } = fixture({ read: () => rows });
  expect(
    await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [install] }),
  ).toMatchObject({ status: 'refused', blockers: [{ kind }] });
  expect(calls.filter((call) => call.args?.[4] === 'list').length).toBeGreaterThanOrEqual(1);
  expect(calls.every((call) => call.args?.[2] === 'query' || call.args?.[4] === 'list')).toBe(true);
});

it('updates a matching Ready container without changing its inventory projection', async () => {
  const { driver, probes, writes } = fixture({ read: () => [{ ...running[0], status: 'Ready' }] });
  expect(await driver.get('guest')).toMatchObject({ status: 'other', rawStatus: 'Ready' });
  expect(
    await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [install] }),
  ).toMatchObject({ status: 'completed', steps: [{ status: 'changed' }] });
  expect(probes).toHaveLength(1);
  expect(writes).toHaveLength(1);
});

it('validates the entire plan and streaming capability before any dispatch', async () => {
  const { driver, calls } = fixture();
  await expect(
    updateGuest(driver, 'guest', {
      expectedInstanceId: id,
      steps: [install, { ...install, path: '/etc/../file' }],
    }),
  ).rejects.toMatchObject({ outcome: 'not-applied', cause: expect.any(TypeError) as TypeError });
  await expect(
    updateGuest(driver, 'guest', {
      expectedInstanceId: id,
      steps: [{ ...batch, steps: [{ ...install, path: batch.path }] }],
    }),
  ).rejects.toMatchObject({ outcome: 'not-applied', cause: expect.any(TypeError) as TypeError });
  const streaming = { ...run, output: 'stream' } as const;
  expect(
    await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [install, streaming] }),
  ).toMatchObject({ status: 'refused', blockers: [{ kind: 'unsupported-capability' }] });
  const withStream = fixture({
    stream: () => {
      throw new Error('Unexpected stream');
    },
  });
  expect(
    await updateGuest(withStream.driver, 'guest', { expectedInstanceId: id, steps: [streaming] }),
  ).toMatchObject({ status: 'refused', blockers: [{ kind: 'unsupported-capability' }] });
  expect(calls).toEqual([]);
  expect(withStream.calls).toEqual([]);
});

it.each(['buffered', 'stream'] as const)(
  'refuses ambiguous remote names before lookup or %s execution',
  async (output) => {
    for (const remote of ['user.fixture=blue', 'other:remote', '']) {
      const calls: ExecRequest[] = [];
      const driver = createLxdDriver({
        project: 'example',
        canStart: () => false,
        exec: (request) => {
          calls.push(request);
          return Promise.resolve(result(`${remote}\n`));
        },
        streamingExec: (request) => {
          calls.push(request);
          return Promise.resolve({ exitCode: 0, signal: null });
        },
      });
      expect(
        await updateGuest(driver, 'guest', {
          expectedInstanceId: id,
          steps: [{ ...run, output }],
          onOutput: () => {},
        }),
      ).toMatchObject({ status: 'refused', blockers: [{ kind: 'uncertain-observation' }] });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.args?.[2]).toBe('remote');
    }
  },
);

it('probes before mutating and rechecks identity after the probe and before every phase', async () => {
  const unavailable = fixture({ probe: () => Promise.resolve({ ...result(''), exitCode: 1 }) });
  expect(
    await updateGuest(unavailable.driver, 'guest', { expectedInstanceId: id, steps: [install] }),
  ).toMatchObject({ status: 'refused', blockers: [{ kind: 'unsupported-capability' }] });
  expect(unavailable.writes).toEqual([]);
  const replaced = fixture({ read: (index) => (index < 2 ? running : []) });
  expect(
    await updateGuest(replaced.driver, 'guest', { expectedInstanceId: id, steps: [install, run] }),
  ).toMatchObject({
    status: 'partial',
    steps: [
      { step: [0], status: 'changed' },
      { step: [1], status: 'skipped', reason: 'Guest instance was not found' },
    ],
  });
  expect(replaced.writes).toHaveLength(1);
  expect(
    replaced.calls
      .filter((request) => request.args?.[2] !== 'query')
      .map((request) => request.args?.[4]),
  ).toEqual(['list', 'list', 'exec', 'list', 'list', 'exec', 'list']);
});

it('bounds probe capture and refuses mutation if the executor reports overflow', async () => {
  const { driver, probes, writes } = fixture({
    probe: () => Promise.reject(new Error('Command output capture limit exceeded')),
  });
  const outcome = await updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    steps: [{ ...run, maxOutputBytes: 1 }],
  });
  expect(outcome).toMatchObject({
    status: 'refused',
    blockers: [{ kind: 'uncertain-observation' }],
  });
  expect(probes).toHaveLength(1);
  expect(probes[0]).toMatchObject({ maxCaptureBytes: 16_384, maxStderrBytes: 16_384 });
  expect(writes).toHaveLength(0);
});

it('refuses before dispatch when an actual executor overflows the probe capture', async () => {
  const local = createLocalExec();
  const { driver, writes } = fixture({
    probe: (request) =>
      local({
        ...request,
        command: process.execPath,
        args: ['-e', "process.stdout.write('x'.repeat(20000))"],
      }),
  });
  const outcome = await updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    steps: [{ ...run, maxOutputBytes: 1 }],
  });
  expect(outcome).toMatchObject({
    status: 'refused',
    blockers: [{ kind: 'uncertain-observation' }],
  });
  expect(writes).toHaveLength(0);
});

it('snapshots the plan before reading and sends literal argv and binary input through one scoped batch', async () => {
  const bytes = Uint8Array.of(0, 255);
  const argv: string[] = [...run.argv];
  const { driver, writes } = fixture({
    read: () => {
      bytes[0] = 44;
      argv[1] = 'mutated';
      return running;
    },
    write: () =>
      Promise.resolve(
        result(
          frames(
            ['result', 0, 'already-satisfied'],
            ['stdout', 1, 'AP8='],
            ['result', 1, 'completed', 0, null],
            ['done'],
          ),
        ),
      ),
  });
  const outcome = await updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    steps: [
      {
        ...batch,
        steps: [
          { ...install, bytes },
          { ...run, argv },
        ],
      },
    ],
  });
  expect(outcome).toMatchObject({
    status: 'completed',
    steps: [
      { step: [0, 0], status: 'already-satisfied' },
      {
        step: [0, 1],
        status: 'completed',
        result: { exitCode: 0, stdoutBytes: Buffer.from([0, 255]) },
      },
    ],
  });
  expect(writes).toHaveLength(1);
  const request = writes[0];
  if (!request) throw new Error('Missing update request');
  expect(request.args?.slice(0, 10)).toEqual([
    'LXC_ALIASES=1',
    'lxc',
    '--project',
    'example',
    'exec',
    '--force-noninteractive',
    '--',
    'local:guest',
    'python3',
    '-I',
  ]);
  expect(body(request)).toMatchObject({
    lock: { path: batch.path, waitSeconds: 0, createMode: 0o640 },
    steps: [{ bytes: 'AP8=' }, { argv: run.argv, as: run.as, stdin: '/wA=' }],
  });
});

it.each(['lock-busy', 'failed'])(
  'distinguishes lock %s from dispatched children',
  async (status) => {
    const { driver, writes } = fixture({
      write: () => Promise.resolve(result(frames(['lock', status], ['done']))),
    });
    expect(
      await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [batch, install] }),
    ).toMatchObject({
      status: 'partial',
      steps: [
        { step: [0], status },
        { step: [0, 0], status: 'skipped' },
        { step: [0, 1], status: 'skipped' },
        { step: [0, 2], status: 'skipped' },
        { step: [1], status: 'skipped' },
      ],
    });
    expect(writes).toHaveLength(1);
  },
);

it('stops after a confirmed precondition mismatch and never dispatches remaining phases', async () => {
  const { driver, writes } = fixture({
    write: () =>
      Promise.resolve(
        result(
          frames(['result', 0, 'precondition-failed', 'Guest file contents differ'], ['done']),
        ),
      ),
  });
  expect(
    await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [batch, install] }),
  ).toMatchObject({
    status: 'partial',
    steps: [
      { step: [0, 0], status: 'precondition-failed' },
      { step: [0, 1], status: 'skipped' },
      { step: [0, 2], status: 'skipped' },
      { step: [1], status: 'skipped' },
    ],
  });
  expect(writes).toHaveLength(1);
});

it.each(['lock-busy', 'failed'])(
  'keeps lock refusal %s conclusive after losing done',
  async (status) => {
    const { driver, writes } = fixture({
      write: () =>
        Promise.resolve({ ...result(frames(['lock', status]) + '["done"'), exitCode: 1 }),
    });
    expect(
      await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [batch, install] }),
    ).toMatchObject({
      status: 'indeterminate',
      transportFailures: [{ phase: 0 }],
      steps: [
        { step: [0], status },
        { step: [0, 0], status: 'skipped' },
        { step: [0, 1], status: 'skipped' },
        { step: [0, 2], status: 'skipped' },
        { step: [1], status: 'skipped' },
      ],
    });
    expect(writes).toHaveLength(1);
  },
);

it('preserves publication evidence and stops after staging cleanup fails', async () => {
  const reason = 'Guest file was published but staging cleanup failed';
  const { driver, writes } = fixture({
    write: () =>
      Promise.resolve(
        result(frames(['result', 0, 'changed-with-cleanup-failure', reason], ['done'])),
      ),
  });
  expect(
    await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [batch, install] }),
  ).toMatchObject({
    status: 'partial',
    steps: [
      {
        step: [0, 0],
        status: 'changed-with-cleanup-failure',
        reason: 'Guest step failed',
        providerDiagnostic: reason,
      },
      { step: [0, 1], status: 'skipped' },
      { step: [0, 2], status: 'skipped' },
      { step: [1], status: 'skipped' },
    ],
  });
  expect(writes).toHaveLength(1);
});

it('keeps the acknowledged prefix and marks a submitted batch suffix uncertain on disconnect', async () => {
  const { driver, writes } = fixture({
    write: () =>
      Promise.resolve({ ...result(frames(['result', 0, 'changed']) + '["result"'), exitCode: 1 }),
  });
  expect(
    await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [batch, install] }),
  ).toMatchObject({
    status: 'indeterminate',
    steps: [
      { step: [0, 0], status: 'changed' },
      { step: [0, 1], status: 'indeterminate' },
      { step: [0, 2], status: 'indeterminate' },
      { step: [1], status: 'skipped' },
    ],
  });
  expect(writes).toHaveLength(1);
});

it('preserves stderr from a failed client exit without supervisor frames', async () => {
  const { driver } = fixture({
    write: () => Promise.resolve({ ...result(''), exitCode: 1, stderr: 'LXD client diagnostic' }),
  });
  const outcome = await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [install] });
  expect(outcome).toMatchObject({
    status: 'indeterminate',
    steps: [
      {
        status: 'indeterminate',
        reason: 'Guest update acknowledgement was lost',
        providerDiagnostic: 'LXD client diagnostic',
      },
    ],
  });
});

it('bounds retained transport diagnostics', async () => {
  const { driver } = fixture({
    write: () =>
      Promise.resolve({
        ...result(''),
        exitCode: 1,
        stderr: 'x'.repeat(8000) + 'y'.repeat(20_000),
      }),
  });
  const outcome = await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [install] });
  if (outcome.status === 'refused') throw new Error('unexpected refusal');
  expect(outcome.steps[0]?.providerDiagnostic).toBe('x'.repeat(8000) + 'y'.repeat(8384));
});

it('bounds streaming transport diagnostics across chunks', async () => {
  const { driver } = fixture({
    stream: async (_request, sink) => {
      await sink('stderr', Buffer.alloc(8000, 120));
      await sink('stderr', Buffer.alloc(20_000, 121));
      return { exitCode: 1, signal: null };
    },
  });
  const outcome = await updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    steps: [{ ...run, output: 'stream' }],
    onOutput: () => {},
  });
  if (outcome.status === 'refused') throw new Error('unexpected refusal');
  expect(outcome.steps[0]?.providerDiagnostic).toBe('x'.repeat(8000) + 'y'.repeat(8384));
});

it('retains client stderr even when buffered frame decoding fails', async () => {
  const { driver } = fixture({
    write: () =>
      Promise.resolve({
        ...result('invalid\n'),
        exitCode: 1,
        stderr: 'client decoding diagnostic',
      }),
  });
  const outcome = await updateGuest(driver, 'guest', { expectedInstanceId: id, steps: [install] });
  expect(outcome).toMatchObject({
    status: 'indeterminate',
    steps: [
      {
        status: 'indeterminate',
        reason: 'Guest update acknowledgement was lost',
        providerDiagnostic: 'client decoding diagnostic',
      },
    ],
  });
});

it('retains the cause when a locked phase loses its release receipt', async () => {
  const cause = new Error('connection after child receipts');
  const { driver } = fixture({
    stream: async (_request, sink) => {
      await sink(
        'stdout',
        Buffer.from(
          frames(
            ['result', 0, 'changed'],
            ['result', 1, 'completed', 0, null],
            ['result', 2, 'changed'],
          ),
        ),
      );
      throw cause;
    },
  });
  const outcome = await updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    steps: [{ ...batch, steps: [install, { ...run, output: 'stream' }, install] }],
    onOutput: () => {},
  });
  expect(outcome).toMatchObject({
    status: 'indeterminate',
    steps: [
      { step: [0, 0], status: 'changed' },
      { step: [0, 1], status: 'completed' },
      { step: [0, 2], status: 'changed' },
      {
        step: [0],
        status: 'indeterminate',
        cause,
        reason: 'Guest lock release was not acknowledged',
      },
    ],
  });
});

it('retains raw transport stderr if a locked streaming phase loses its reply', async () => {
  const cause = new Error('transport closed');
  const { driver } = fixture({
    stream: async (_request, sink) => {
      await sink(
        'stdout',
        Buffer.from(
          frames(
            ['result', 0, 'changed'],
            ['result', 1, 'completed', 0, null],
            ['result', 2, 'changed'],
          ),
        ),
      );
      await sink('stderr', Buffer.from('client transport detail'));
      throw cause;
    },
  });
  const outcome = await updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    steps: [{ ...batch, steps: [install, { ...run, output: 'stream' }, install] }],
    onOutput: () => {},
  });
  expect(outcome).toMatchObject({
    status: 'indeterminate',
    steps: [
      {},
      {},
      {},
      {
        status: 'indeterminate',
        cause,
        reason: 'Guest lock release was not acknowledged',
        providerDiagnostic: 'client transport detail',
      },
    ],
  });
});

it('applies output backpressure before exit and treats sink failure as uncertain', async () => {
  const gate = guestUpdateLatch();
  const output = guestUpdateLatch();
  const controller = new AbortController();
  const { driver, writes } = fixture({
    stream: async (request, sink) => {
      expect(request.signal).toBe(controller.signal);
      expect(body(request)).toMatchObject({ steps: [{}, { stdin: '/wA=' }, {}] });
      await sink(
        'stdout',
        Buffer.from(
          frames(
            ['result', 0, 'changed'],
            ['stderr', 1, '/wA='],
            ['result', 1, 'completed', 0, null],
          ),
        ),
      );
      return { exitCode: 0, signal: null };
    },
  });
  let finished = false;
  const execution = updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    signal: controller.signal,
    steps: [{ ...batch, steps: [install, { ...run, output: 'stream' }, install] }, install],
    onOutput: async (chunk) => {
      expect(chunk).toEqual({ step: [0, 1], channel: 'stderr', bytes: Buffer.from([255, 0]) });
      output.resolve();
      await gate.promise;
      throw new Error('sink failed');
    },
  }).then((value) => {
    finished = true;
    return value;
  });
  await Promise.race([
    output.promise,
    execution.then(() => {
      throw new Error('Update exited before delivering output');
    }),
  ]);
  expect(finished).toBe(false);
  gate.resolve();
  expect(await execution).toMatchObject({
    status: 'indeterminate',
    steps: [
      { step: [0, 0], status: 'changed' },
      { step: [0, 1], status: 'indeterminate' },
      { step: [0, 2], status: 'indeterminate' },
      { step: [1], status: 'skipped' },
    ],
  });
  expect(writes).toEqual([]);
});

it('propagates pre-dispatch cancellation and reports cancellation during dispatch as uncertain', async () => {
  const aborted = new AbortController();
  const reason = new Error('Cancelled');
  const { driver, calls } = fixture({
    write: (request) => {
      aborted.abort(reason);
      expect(request.signal).toBe(aborted.signal);
      return Promise.reject(reason);
    },
  });
  expect(
    await updateGuest(driver, 'guest', {
      expectedInstanceId: id,
      signal: aborted.signal,
      steps: [install, install],
    }),
  ).toMatchObject({
    status: 'indeterminate',
    steps: [
      {
        step: [0],
        status: 'indeterminate',
        reason: 'Guest update was cancelled after dispatch',
        cause: reason,
      },
      { step: [1], status: 'skipped' },
    ],
  });
  const before = calls.length;
  await expect(
    updateGuest(driver, 'guest', {
      expectedInstanceId: id,
      signal: aborted.signal,
      steps: [install],
    }),
  ).rejects.toMatchObject({ outcome: 'not-applied', cause: reason });
  expect(calls).toHaveLength(before);
});

it('keeps a typed cancellation reason as the cause before guest dispatch', async () => {
  const controller = new AbortController();
  const reason = new TypeError('cancelled by caller');
  controller.abort(reason);
  const { driver, writes } = fixture();
  const error: unknown = await updateGuest(driver, 'guest', {
    expectedInstanceId: id,
    signal: controller.signal,
    steps: [install],
  }).catch((caught: unknown) => caught);
  expect(error).toMatchObject({ outcome: 'not-applied', cause: reason });
  expect(writes).toHaveLength(0);
});

it.each([
  '*.timer',
  '/etc/systemd/system/example.timer',
  'worker@.service',
  'worker',
  'worker.timer\n',
])('refuses ambiguous systemd target %s before dispatch', async (unit) => {
  const { driver, calls } = fixture();
  await expect(
    updateGuest(driver, 'guest', {
      expectedInstanceId: id,
      steps: [install, { kind: 'systemd', action: 'enable', unit }],
    }),
  ).rejects.toMatchObject({ outcome: 'not-applied', cause: expect.any(TypeError) as TypeError });
  expect(calls).toEqual([]);
});

it('probes the system manager before earlier file steps and refuses if unavailable', async () => {
  const { driver, probes, writes } = fixture({
    probe: (request) => {
      expect(body(request)).toMatchObject({ probe: true, systemd: true });
      return Promise.resolve({ ...result(''), exitCode: 1 });
    },
  });
  expect(
    await updateGuest(driver, 'guest', {
      expectedInstanceId: id,
      steps: [install, { kind: 'systemd', action: 'daemon-reload' }],
    }),
  ).toMatchObject({ status: 'refused', blockers: [{ kind: 'unsupported-capability' }] });
  expect(probes).toHaveLength(1);
  expect(writes).toEqual([]);
});

it.each([true, false])(
  'orders named systemd actions after lock scope completion (%s)',
  async (released) => {
    const service = 'worker@one.service';
    const { driver, writes } = fixture({
      write: (request) => {
        switch (writes.length) {
          case 1:
            expect(body(request)).toMatchObject({
              lock: { path: batch.path },
              steps: [{ kind: 'install-file' }],
            });
            return Promise.resolve(
              result(frames(['result', 0, 'changed'], ...(released ? [['done']] : []))),
            );
          case 2:
            expect(body(request)).toEqual({
              steps: [{ kind: 'systemd', action: 'start', unit: service }],
            });
            return Promise.resolve(result(frames(['result', 0, 'already-satisfied'], ['done'])));
          case 3:
            expect(body(request)).toEqual({
              steps: [{ kind: 'systemd', action: 'restart', unit: service }],
            });
            return Promise.resolve(result(frames(['result', 0, 'completed'], ['done'])));
          default:
            throw new Error('Unexpected dispatch');
        }
      },
    });
    const outcome = await updateGuest(driver, 'guest', {
      expectedInstanceId: id,
      steps: [
        { ...batch, steps: [install] },
        { kind: 'systemd', action: 'start', unit: service },
        { kind: 'systemd', action: 'restart', unit: service },
      ],
    });
    expect(outcome).toMatchObject(
      released
        ? {
            status: 'completed',
            steps: [
              { step: [0, 0], status: 'changed' },
              { step: [1], status: 'already-satisfied' },
              { step: [2], status: 'completed' },
            ],
          }
        : {
            status: 'indeterminate',
            steps: [
              { step: [0, 0], status: 'changed' },
              { step: [0], status: 'indeterminate' },
              { step: [1], status: 'skipped' },
              { step: [2], status: 'skipped' },
            ],
          },
    );
    expect(writes).toHaveLength(released ? 3 : 1);
  },
);
