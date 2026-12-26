/** Configuration writes must be bound to the exact instance version they were decided from. */
import { expect, it } from 'vitest';
import type { ExecResult } from '../../src/exec.js';
import { LxdConflictError } from '../../src/lxd-driver.js';
import type { FakeLxd } from '../support/fake-lxd.js';
import { configWrites, isWrite, runWrite } from '../support/lxd-write-operations.js';

const writes = Object.entries(configWrites);
const instanceUrl = 'http://lxd/1.0/instances/pod?project=default';

/** Change only the version header of an instance read. */
function withEtag(response: ExecResult, header: string): ExecResult {
  return { ...response, stdout: response.stdout.replace(/ETag: [^\r]*\r\n/, header) };
}

it.each(
  writes.flatMap(([name, write]) =>
    [
      ['missing', ''],
      ['empty', 'ETag: \r\n'],
      ['weak', 'ETag: W/"version"\r\n'],
      ['wildcard', 'ETag: *\r\n'],
      ['unquoted', 'ETag: version\r\n'],
      ['repeated', 'ETag: "one"\r\nETag: "two"\r\n'],
    ].map(([label = '', header = '']) => ({ name, write, label, header })),
  ),
)('does not write $name against a $label version', async ({ write, header }) => {
  const result = await runWrite(write, async (request, _call, fake) => {
    const response = await fake.exec(request);
    return request.args?.at(-1) === instanceUrl ? withEtag(response, header) : response;
  });
  expect(result.error).toMatchObject({ outcome: 'not-applied' });
  expect(result.calls.filter(isWrite)).toEqual([]);
  expect(result.after).toBe(result.before);
});

const changes: Record<string, (fake: FakeLxd) => unknown> = {
  'another configuration change': (fake) =>
    fake.exec({
      command: 'env',
      args: ['LXC_ALIASES=1', 'lxc', '--project', 'default', 'config', 'set', 'pod', 'user.a=b'],
    }),
  'a replacement of the same name': (fake) => {
    fake.replaceIncarnation('pod');
  },
};

it.each(
  writes.flatMap(([name, write]) =>
    Object.entries(changes).map(([label, change]) => ({ name, write, label, change })),
  ),
)('reports a conflict once when $label precedes the $name request', async ({ write, change }) => {
  let changed = '';
  const result = await runWrite(write, async (request, _call, fake) => {
    if (isWrite(request) && !changed) {
      await change(fake);
      changed = fake.snapshot();
    }
    return fake.exec(request);
  });
  expect(changed).not.toBe('');
  expect(result.after).toBe(changed);
  expect(result.fake.cpuWeight).toBe('100');
  expect(result.calls.filter(isWrite)).toHaveLength(1);
  if (result.error === undefined)
    for (const setting of Object.values(result.value as object))
      expect(setting).toMatchObject({ status: 'conflict' });
  else {
    expect(result.error).toBeInstanceOf(LxdConflictError);
    expect(result.error).toMatchObject({ outcome: 'failed' });
  }
});

it.each(writes)('keeps the instance description when writing %s', async (_name, write) => {
  // LXD's PATCH replaces an omitted description with an empty one.
  // https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/instance_patch.go
  const result = await runWrite(write, (request, _call, fake) => fake.exec(request));
  expect(result.error).toBeUndefined();
  expect(result.after).toContain('"description":"existing description"');
});

it('sends nothing when setEnvironment has no entries', async () => {
  const result = await runWrite(
    { status: 'running', run: (driver) => driver.setEnvironment('pod', {}) },
    (request, _call, fake) => fake.exec(request),
  );
  expect(result.error).toBeUndefined();
  expect(result.calls).toEqual([]);
});
