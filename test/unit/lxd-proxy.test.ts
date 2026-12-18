/** Remote routing follows LXD's HTTPS proxy environment rules. */
import { expect, it } from 'vitest';
import { lxdUsesHttpsProxy } from '../../src/lxd/proxy.js';

it.each([
  ['https://server.example.test:8443', '', '', false],
  ['https://server.example.test:8443', 'proxy:3128', '', true],
  ['https://server.example.test:8443', 'proxy:3128', '.example.test', false],
  ['https://192.0.2.1:8443', 'proxy:3128', '192.0.2.0/24', false],
  ['https://127.0.0.1:8443', 'proxy:3128', '', false],
  ['https://127.example.test:8443', 'proxy:3128', '', true],
  ['https://[2001:db8::1]:8443', 'proxy:3128', '2001:db8::/32', true],
  ['https://[2001:db8::1]:8443', 'proxy:3128', '[2001:db8::1]', false],
  ['https://[2001:0db8::1]:8443', 'proxy:3128', '[2001:db8::1]', true],
  ['https://server.example.test', 'proxy:3128', '*', false],
  ['https://notexample.test', 'proxy:3128', 'example.test', true],
])('classifies %s with proxy %s and bypass %s', (url, proxy, noProxy, expected) => {
  expect(lxdUsesHttpsProxy(url, proxy, noProxy)).toBe(expected);
});
