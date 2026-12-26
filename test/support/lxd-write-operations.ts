/** Public LXD writes with the instance state each one needs, for fault sweeps. */
import type { Exec, ExecRequest } from '../../src/exec.js';
import { createLxdDriver, type LxdDriver } from '../../src/lxd-driver.js';
import { parseApplyRequest } from '../../src/settings.js';
import { FakeLxd } from './fake-lxd.js';

/** Submitted value that must never reach a library-owned message. */
export const submittedSecret = 'secret-token';

type Identity = { expectedInstanceId?: string };
type Write = {
  readonly status: 'running' | 'stopped' | 'frozen';
  readonly run: (driver: LxdDriver, identity: Identity) => Promise<unknown>;
};

/** Parse the request inside the operation so the driver receives its own parser's value. */
function apply(settings: object): Write['run'] {
  return (driver) => {
    const request = parseApplyRequest(settings);
    if (!request.ok) throw new Error(request.error);
    return driver.apply('pod', request.value);
  };
}
const memoryMax = { action: 'set', value: 268435456 };
const cpuWeight = { action: 'set', value: 500 };

/** Lifecycle writes that accept an expected incarnation. */
export const lifecycleWrites = {
  start: { status: 'stopped', run: (d, id) => d.start('pod', id) },
  'start frozen': { status: 'frozen', run: (d, id) => d.start('pod', id) },
  restart: { status: 'running', run: (d, id) => d.restart('pod', id) },
  pause: { status: 'running', run: (d, id) => d.pause('pod', id) },
  resume: { status: 'frozen', run: (d, id) => d.resume('pod', id) },
  stop: { status: 'running', run: (d, id) => d.stop('pod', { timeoutSeconds: 5, ...id }) },
  forceStop: { status: 'running', run: (d, id) => d.forceStop('pod', id) },
  remove: { status: 'stopped', run: (d, id) => d.remove('pod', id) },
  forceRemove: { status: 'running', run: (d, id) => d.forceRemove('pod', id) },
} satisfies Record<string, Write>;

/** Writes to instance configuration made through the HTTP API. */
export const configWrites = {
  setEnvironment: {
    status: 'stopped',
    run: (d) => d.setEnvironment('pod', { TOKEN: submittedSecret }),
  },
  pinIPv4: {
    status: 'stopped',
    run: (d) => d.pinIPv4('pod', { device: 'eth0', address: '203.0.113.7' }),
  },
  'apply memory': { status: 'running', run: apply({ memoryMax }) },
  'apply cpu': { status: 'running', run: apply({ cpuWeight }) },
  'apply both': { status: 'running', run: apply({ memoryMax, cpuWeight }) },
} satisfies Record<string, Write>;

/** Writes delegated to the lxc client, whose failures are never structured. */
export const clientWrites = {
  create: {
    status: 'stopped',
    run: (d) => d.create('image', 'new', { config: { 'user.token': submittedSecret } }),
  },
  launch: {
    status: 'stopped',
    run: (d) => d.launch('image', 'new', { config: { 'user.token': submittedSecret } }),
  },
  setMetadata: {
    status: 'stopped',
    run: (d) => d.setMetadata('pod', { 'user.token': submittedSecret }),
  },
  addDiskDevice: {
    status: 'stopped',
    run: (d) => d.addDiskDevice('pod', 'data', { source: '/srv/data', target: '/data' }),
  },
  addTunDevice: { status: 'stopped', run: (d) => d.addTunDevice('pod') },
} satisfies Record<string, Write>;

/** Every write covered by the sweeps. */
export const lxdWrites: Record<string, Write> = {
  ...lifecycleWrites,
  ...configWrites,
  ...clientWrites,
};

/** Recognize a mutating dispatch from its wire form rather than the driver's own accounting. */
export function isWrite({ command, args = [] }: ExecRequest): boolean {
  if (command === 'curl') return args.includes('--request');
  if (command === 'sh') return true;
  return (
    command === 'env' &&
    args.some((arg) => ['init', 'launch', 'config', 'import', 'start', 'delete'].includes(arg))
  );
}

/** Run one write against a fresh backend, passing each numbered executor call to `intercept`. */
export async function runWrite(
  write: Write,
  intercept: (request: ExecRequest, call: number, fake: FakeLxd) => ReturnType<Exec>,
  fenced = false,
) {
  const fake = new FakeLxd();
  const setup = createLxdDriver({ project: 'default', canStart: () => true, exec: fake.exec });
  await (write.status === 'stopped' ? setup.create('image', 'pod') : setup.launch('image', 'pod'));
  if (write.status === 'frozen') await setup.pause('pod');
  const expectedInstanceId = (await setup.get('pod'))?.instanceId;
  if (expectedInstanceId === undefined) throw new Error('Missing identity');
  const before = fake.snapshot();
  const calls: ExecRequest[] = [];
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: (request) => {
      calls.push(request);
      return intercept(request, calls.length, fake);
    },
  });
  const settled = await write.run(driver, fenced ? { expectedInstanceId } : {}).then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error }),
  );
  return { ...settled, calls, fake, before, after: fake.snapshot(), expectedInstanceId };
}
