/** Refuse nonlocal client defaults before issuing any mutating command. */
import { expect, it, vi } from 'vitest';
import { requireLocalRemote } from '../../examples/lxd.js';

it('refuses a remote daemon before any writes', async () => {
  const command = vi
    .fn()
    .mockResolvedValueOnce('remote')
    .mockResolvedValueOnce(JSON.stringify({ remote: { Addr: 'https://example.invalid:8443' } }));
  await expect(requireLocalRemote(command)).rejects.toThrow('local');
  expect(command.mock.calls).toEqual([
    [['remote', 'get-default']],
    [['remote', 'list', '--format', 'json']],
  ]);
});
