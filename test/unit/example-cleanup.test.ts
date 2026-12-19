/** Cleanup retains lifecycle failures while making a best effort to remove a pod. */
import { describe, expect, it, vi } from 'vitest';
import { cleanupPod, withCleanup } from '../../examples/lxd.js';

describe('example cleanup', () => {
  it.each(['inventory', 'remove'])(
    'keeps the lifecycle error when %s fails after creation',
    async (fault) => {
      const lifecycle = new Error('settings failed');
      const get = vi.fn();
      if (fault === 'inventory')
        get.mockRejectedValueOnce(new Error('inventory')).mockResolvedValueOnce(undefined);
      else get.mockResolvedValueOnce({}).mockResolvedValueOnce({});
      const forceRemove =
        fault === 'remove'
          ? vi.fn().mockRejectedValue(new Error('remove'))
          : vi.fn().mockResolvedValue(undefined);
      const cleanup = () => cleanupPod({ get, forceRemove }, 'example');
      await expect(withCleanup(() => Promise.reject(lifecycle), cleanup)).rejects.toMatchObject({
        errors:
          fault === 'inventory'
            ? [lifecycle, new Error(fault)]
            : [lifecycle, new Error(fault), new Error('Pod remains')],
      });
      expect(forceRemove).toHaveBeenCalledOnce();
      expect(get).toHaveBeenCalledTimes(2);
    },
  );
  it('retains the lifecycle failure alongside a cleanup failure', async () => {
    const lifecycle = new Error('settings');
    const removal = new Error('remove');
    const cleanup = vi.fn().mockResolvedValue([removal]);
    await expect(withCleanup(() => Promise.reject(lifecycle), cleanup)).rejects.toMatchObject({
      errors: [lifecycle, removal],
    });
    expect(cleanup).toHaveBeenCalledOnce();
  });
  it('retains lifecycle and configuration cleanup failures across nested cleanup', async () => {
    const lifecycle = new Error('lifecycle');
    const pod = new Error('pod cleanup');
    const configuration = new Error('configuration cleanup');
    await expect(
      withCleanup(
        () =>
          withCleanup(
            () => Promise.reject(lifecycle),
            () => Promise.resolve([pod]),
          ),
        () => Promise.resolve([configuration]),
      ),
    ).rejects.toMatchObject({ errors: [lifecycle, pod, configuration] });
  });
  it('attempts removal after an indeterminate inventory and confirms absence', async () => {
    const get = vi
      .fn()
      .mockRejectedValueOnce(new Error('inventory'))
      .mockResolvedValueOnce(undefined);
    const forceRemove = vi.fn().mockResolvedValue(undefined);
    const errors = await cleanupPod({ get, forceRemove }, 'example');
    expect(forceRemove).toHaveBeenCalledWith('example');
    expect(get).toHaveBeenCalledTimes(2);
    expect(errors.map(String)).toEqual(['Error: inventory']);
  });
  it('reports a removal failure and checks whether the pod remains', async () => {
    const get = vi.fn().mockResolvedValue({}).mockResolvedValueOnce({});
    const forceRemove = vi.fn().mockRejectedValue(new Error('remove'));
    const errors = await cleanupPod({ get, forceRemove }, 'example');
    expect(get).toHaveBeenCalledTimes(2);
    expect(errors.map(String)).toEqual(['Error: remove', 'Error: Pod remains']);
  });
});
