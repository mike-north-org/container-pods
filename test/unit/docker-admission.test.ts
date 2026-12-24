/**
 * Caller authority and transport failure boundaries for exec admission.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 */
import { expect, it, vi } from 'vitest';
import { dockerAdmission } from '../../src/docker/admission.js';
import type { ExecRequest } from '../../src/exec.js';

const id = 'a'.repeat(64);
const config = {
  namespace: 'test',
  daemonId: 'fixture',
  stateDirectory: '/state',
  dockerd: '/bin/dockerd',
  socket: '/socket',
  python: '/python',
  timeoutMs: 1000,
};
it('snapshots literal argv before fresh authorization and never replays lost evidence', async () => {
  const argv = ['/bin/tool', '--', '$(literal)', ''];
  const exec = vi.fn((request: ExecRequest) => {
    expect(request.args?.join(' ')).not.toContain('$(literal)');
    return Promise.reject(Error('lost'));
  });
  const grant = vi.fn(() => {
    argv[0] = 'changed';
    return { local: true, quiescent: true, exclusive: true };
  });
  const admit = dockerAdmission({ ...config, exec, authorize: grant });
  const original = argv.slice();
  await expect(admit('pod', id, argv)).rejects.toMatchObject({ outcome: 'indeterminate' });
  expect(exec).toHaveBeenCalledTimes(1);
  const wire = Buffer.from(exec.mock.calls[0]?.[0].stdin ?? '');
  expect(JSON.parse(wire.subarray(4).toString())).toMatchObject({
    expected: id,
    argv: original,
    action: 'admission',
  });
  grant.mockReturnValue({ local: true, exclusive: true, quiescent: false });
  await expect(admit('pod', id, argv)).rejects.toMatchObject({ outcome: 'not-applied' });
  expect(exec).toHaveBeenCalledTimes(1);
});
it('rejects unsafe selection and incomplete argv before calling the executor', async () => {
  const exec = vi.fn(() => Promise.reject(Error('unexpected')));
  const admit = dockerAdmission({
    ...config,
    exec,
    authorize: () => ({ local: true, exclusive: true, quiescent: true }),
  });
  for (const argv of [[], [''], ['a\0b'], new Array<string>(2)])
    await expect(admit('pod', id, argv)).rejects.toMatchObject({ outcome: 'not-applied' });
  await expect(admit('pod', id.slice(1), ['run'])).rejects.toMatchObject({
    outcome: 'not-applied',
  });
  await expect(admit('../pod', id, ['run'])).rejects.toMatchObject({ outcome: 'not-applied' });
  expect(exec).not.toHaveBeenCalled();
});
it('bounds the caller even if the executor ignores cancellation', async () => {
  const admit = dockerAdmission({
    ...config,
    timeoutMs: 25,
    exec: () => new Promise(() => {}),
    authorize: () => ({ local: true, exclusive: true, quiescent: true }),
  });
  await expect(admit('pod', id, ['run'])).rejects.toMatchObject({ outcome: 'indeterminate' });
});
