/** Lost, damaged and hostile executor replies must never overstate what a mutation established. */
import { expect, it } from 'vitest';
import {
  createBareLinuxDriver,
  createBareMacosDriver,
  type BareDriver,
  type BareDriverOptions,
} from '../../src/bare-driver.js';
import type { ExecRequest, ExecResult } from '../../src/exec.js';
import { parseApplyRequest } from '../../src/settings.js';

const secret = 'provider-secret-sentinel';
const parsedRequest = parseApplyRequest({
  nice: { action: 'set', value: 5 },
  extensions: { darwinBackground: { action: 'set', value: true } },
});
if (!parsedRequest.ok) throw new Error(parsedRequest.error);
const settings = parsedRequest.value;

const methods: Record<string, (driver: BareDriver) => Promise<unknown>> = {
  create: (driver) => driver.create('/image', 'work'),
  launch: (driver) => driver.launch('/image', 'work'),
  start: (driver) => driver.start('work'),
  'conditional start': (driver) => driver.start('work', { expectedInstanceId: 'id' }),
  stop: (driver) => driver.stop('work', { timeoutSeconds: 1 }),
  forceStop: (driver) => driver.forceStop('work'),
  'conditional pause': (driver) => driver.pause('work', { expectedInstanceId: 'id' }),
  'conditional resume': (driver) => driver.resume('work', { expectedInstanceId: 'id' }),
  restart: (driver) => driver.restart('work'),
  remove: (driver) => driver.remove('work'),
  forceRemove: (driver) => driver.forceRemove('work'),
  apply: (driver) => driver.apply('work', settings),
  setMetadata: (driver) => driver.setMetadata('work', { token: secret }),
  export: (driver) => driver.export('work', '/archive'),
  import: (driver) => driver.import('/archive', 'work', '/pods'),
};

/** Replies the node helper writes when each operation succeeds. */
const replies: Record<string, string> = {
  read: '{"status":"stopped","metadata":{},"instanceId":"id"}\n',
  'prepare-restart': '"id"\n',
  'prepare-import': 'running\n"id"\n',
  create: 'published\n',
  export: 'published\n',
  'finish-import': 'published\n',
};
const observations = ['read', 'identity-check'];
const operationOf = (call: ExecRequest) => call.args?.[5] ?? '';
const reply = (stdout = '', exitCode: number | null = 0): ExecResult => ({
  exitCode,
  signal: exitCode === null ? 'SIGKILL' : null,
  stdout,
  stderr: '',
});

/** Run one method, optionally replacing the reply to one executor call. */
async function run(
  method: (driver: BareDriver) => Promise<unknown>,
  fault?: (index: number, operation: string) => Promise<ExecResult> | undefined,
  options: Partial<BareDriverOptions> = {},
) {
  const calls: string[] = [];
  const driver = createBareMacosDriver({
    python: '/python',
    root: '/pods',
    startFence: () => true,
    exec: (call) => {
      const operation = operationOf(call);
      calls.push(operation);
      return (
        fault?.(calls.length - 1, operation) ?? Promise.resolve(reply(replies[operation] ?? ''))
      );
    },
    ...options,
  });
  const failure = await method(driver).then(
    () => undefined,
    (error: unknown) => ({ error: error as Error & { outcome?: string } }),
  );
  return { calls, error: failure?.error };
}

const dispatchedWrite = (calls: string[]) =>
  calls.some((operation) => !observations.includes(operation));

it.each(Object.entries(methods))(
  'reports a rejected executor call truthfully at every step of %s',
  async (_name, method) => {
    const { calls: steps } = await run(method);
    expect(steps.length).toBeGreaterThan(0);
    for (const [index, operation] of steps.entries()) {
      for (const rejection of [new Error(secret), secret, undefined]) {
        const { calls, error } = await run(method, (at) =>
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- executors may reject with any value
          at === index ? Promise.reject(rejection) : undefined,
        );
        const context = `${operation} at ${String(index)}`;
        expect(calls, context).toEqual(steps.slice(0, index + 1));
        expect(error?.outcome, context).toBe(
          dispatchedWrite(calls) ? 'indeterminate' : 'not-applied',
        );
        expect(error, context).toHaveProperty('cause', rejection);
        expect(error?.message, context).toBe('Mutation failed');
      }
    }
  },
);

it.each(Object.entries(methods))(
  'does not act again or claim an outcome after an unrecognized reply to %s',
  async (_name, method) => {
    const { calls: steps } = await run(method);
    const damaged: ExecResult[] = [
      reply('', null),
      reply('', 1),
      reply('', 78),
      { ...reply('', 255), stderr: secret },
      reply('lock-refused', 1),
      reply(`${secret}lock-refused\n`, 1),
      reply('lock-refused\n', null),
      reply('drain-refused:{}\n', 3),
      reply(`replaced:["${secret}",null]\n`, 2),
      reply(`replaced:"${secret}"\n`, 2),
      reply(`replaced:["id",{"x":"${secret}"}]\n`, 2),
      reply(`quarantine-error:"/${secret}"\n`, 4),
    ];
    for (const index of steps.keys()) {
      for (const result of damaged) {
        const { calls, error } = await run(method, (at) =>
          at === index ? Promise.resolve(result) : undefined,
        );
        const context = `${String(steps[index])}: ${JSON.stringify(result)}`;
        expect(calls, context).toEqual(steps.slice(0, index + 1));
        expect(error?.outcome, context).toBe(
          dispatchedWrite(calls) ? 'indeterminate' : 'not-applied',
        );
        expect(error?.message, context).not.toContain(secret);
        expect(error?.name, context).not.toBe('PodReplacedError');
        expect(error?.name, context).not.toBe('BareQuarantineError');
      }
    }
  },
);

it.each([
  { method: 'forceStop', receipt: 'lock-refused\n', exitCode: 1, outcome: 'failed', slack: 0 },
  {
    method: 'remove',
    receipt: 'drain-refused:{"status":"not-drained","pids":[7],"uninspectable":0}\n',
    exitCode: 3,
    outcome: 'not-applied',
    // The JSON value is already complete before its newline.
    slack: 1,
  },
])(
  'accepts a $receipt refusal only when the receipt is complete',
  async ({ method, receipt, exitCode, outcome, slack }) => {
    const action = methods[method];
    if (!action) throw new Error('unknown method');
    for (let length = 0; length <= receipt.length; length++) {
      const { error } = await run(action, () =>
        Promise.resolve(reply(receipt.slice(0, length), exitCode)),
      );
      expect(error?.outcome, `${String(length)} bytes`).toBe(
        length >= receipt.length - slack ? outcome : 'indeterminate',
      );
    }
  },
);

it.each(['create', 'export', 'import'])(
  'acknowledges a killed %s only after the whole publication receipt',
  async (name) => {
    const method = methods[name];
    if (!method) throw new Error('unknown method');
    const last = (await run(method)).calls.length - 1;
    for (let length = 0; length <= 'published\n'.length; length++) {
      const { error } = await run(method, (at) =>
        at === last ? Promise.resolve(reply('published\n'.slice(0, length), null)) : undefined,
      );
      expect(error?.outcome, `${String(length)} bytes`).toBe(
        length === 'published\n'.length ? undefined : 'indeterminate',
      );
    }
  },
);

it.each([
  { method: 'restart', prepared: '"id"\n' },
  { method: 'import', prepared: 'running\n"id"\n' },
])(
  'asks an identity-aware fence about $method only with the complete prepared identity',
  async ({ method, prepared }) => {
    const action = methods[method];
    if (!action) throw new Error('unknown method');
    for (let length = 0; length <= prepared.length; length++) {
      const fenced: unknown[] = [];
      const { calls, error } = await run(
        action,
        (at) => (at === 0 ? Promise.resolve(reply(prepared.slice(0, length))) : undefined),
        {
          startFenceIdentity: (pod) => {
            fenced.push(pod);
            return true;
          },
        },
      );
      const context = `${String(length)} bytes`;
      if (length >= prepared.length - 1) {
        expect(error, context).toBeUndefined();
        expect(fenced, context).toEqual([{ name: 'work', instanceId: 'id' }]);
      } else {
        expect(fenced, context).toEqual([]);
        expect(calls, context).toHaveLength(1);
        expect(error, context).toMatchObject({
          name: 'BareLockError',
          outcome: 'indeterminate',
          path: '/pods/.container-pods-work.lock',
        });
      }
    }
  },
);

it('names a retained quarantine only within the selected pod', async () => {
  const path = '/pods/work/.quarantine-3f0d9f0e-4d0c-4f0e-9a51-0f2f6a1d7c11';
  const quarantined = (value: string) =>
    run(
      (driver) => driver.remove('work'),
      () => Promise.resolve(reply(`quarantine-error:${JSON.stringify(value)}\n`, 4)),
    );
  expect((await quarantined(path)).error).toMatchObject({
    name: 'BareQuarantineError',
    path,
    outcome: 'indeterminate',
  });
  expect((await quarantined(path.replace('work', 'other'))).error).toMatchObject({
    message: 'Bare remove failed',
    outcome: 'indeterminate',
  });
});

/** Mulberry32: small, deterministic and sufficient for selecting test inputs. */
function random(seed: number) {
  return (bound: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) % bound;
  };
}

it('passes hostile operands intact or refuses them before dispatch', async () => {
  const pieces = ['a', 'B7', '-', '--x', ' ', '"', "'", '\n', '$(id)', '`', '\\', '*', 'é', '🐚'];
  pieces.push('..', '.', '/', '//', '\0', ':', '=', 'expected:', '%', ';');
  const accepted = { name: 0, path: 0 };
  const refused = { name: 0, path: 0 };
  for (let seed = 1; seed <= 600; seed++) {
    const next = random(seed);
    const text = () => Array.from({ length: next(5) }, () => pieces[next(pieces.length)]).join('');
    // Vary one input at a time so an invalid name does not mask path handling.
    const name = seed % 2 ? 'work' : text();
    const path = seed % 2 ? (next(4) ? '/' : '') + text() : '/image';
    const metadata = { [`k${text().replaceAll('=', '')}`]: text() };
    const identity = text();
    const context = JSON.stringify({ seed, name, path, metadata, identity });
    const calls: ExecRequest[] = [];
    const driver = createBareLinuxDriver({
      python: '/python',
      root: '/pods',
      startFence: () => true,
      exec: (call) => {
        calls.push(call);
        return Promise.resolve(reply());
      },
    });
    const attempt = (action: Promise<unknown>) =>
      action.then(
        () => true,
        () => false,
      );
    const validName =
      name.length <= 63 && !name.startsWith('-') && !name.endsWith('-') && /^[\w-]+$/.test(name);
    const validPath =
      path.startsWith('/') &&
      !path.includes('\0') &&
      !path.split('/').some((part) => part === '.' || part === '..');
    // Repeated and trailing separators name the same entry.
    const samePath = '/' + path.split('/').filter(Boolean).join('/');

    const created = await attempt(driver.create(path, name, { metadata }));
    expect(created, context).toBe(validName && validPath);
    if (created) {
      expect(calls[0]?.args?.slice(5, 8), context).toEqual(['create', '/pods', name]);
      expect(calls[0]?.args?.[10], context).toBe(samePath);
      expect(JSON.parse(String(calls[0]?.stdin)), context).toEqual(metadata);
    }
    const exported = await attempt(driver.export(name, path));
    expect(exported, context).toBe(validName && validPath && !path.endsWith('/'));
    if (exported) expect(calls.at(-1)?.args?.slice(10), context).toEqual([samePath]);
    const stopped = await attempt(driver.forceStop(name, { expectedInstanceId: identity }));
    expect(stopped, context).toBe(validName);
    if (stopped) expect(calls.at(-1)?.args?.slice(10), context).toEqual([`expected:${identity}`]);
    expect(calls, context).toHaveLength([created, exported, stopped].filter(Boolean).length);
    (validName ? accepted : refused).name++;
    (validPath ? accepted : refused).path++;
  }
  // The generator must exercise both sides of each rule.
  expect(Math.min(...Object.values(accepted), ...Object.values(refused))).toBeGreaterThan(20);
});
