/** Conditional writes require the server release that locks ETag checks. */
import { expect, it } from 'vitest';
import { supportsConditionalInstanceWrites } from '../../src/lxd/version.js';
import { requireConditionalInstanceWrites } from '../../src/lxd/version.js';

it.each([
  ['5.0.2', false],
  ['5.0.3', true],
  ['5.0.13', true],
  ['5.17', false],
  ['5.18', true],
  ['5.21.11', true],
  ['6.0', true],
  ['unknown', false],
  ['5.18-rc1', false],
])('classifies LXD %s', (version, supported) => {
  expect(supportsConditionalInstanceWrites(version)).toBe(supported);
});

it('queries the hosting member over the resolved connection and refuses an old release', async () => {
  let url = '';
  await expect(
    requireConditionalInstanceWrites(
      (request) => {
        url = request.args?.at(-1) ?? '';
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: 'HTTP/1.1 200 OK\r\n\r\n{"metadata":{"environment":{"server_version":"5.17"}}}',
        });
      },
      { baseUrl: 'http://lxd', curlArgs: ['--unix-socket', '/tmp/lxd.socket'] },
      'p',
      'member-a',
    ),
  ).rejects.toThrow('Unsupported LXD server version');
  expect(url).toBe('http://lxd/1.0?project=p&target=member-a');
});
