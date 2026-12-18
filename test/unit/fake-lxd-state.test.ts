import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { FakeLxd } from '../support/fake-lxd.js';

it('models description changes outside the ETag and PATCH description replacement', async () => {
  const host = new FakeLxd();
  const driver = createLxdDriver({ exec: host.exec, project: 'default', canStart: () => true });
  await driver.create('image-a', 'ctr-1');
  const url = 'http://lxd/1.0/instances/ctr-1?project=default';
  const read = await host.exec({ command: 'curl', args: [url] });
  const etag = /ETag: ([^\r]+)/.exec(read.stdout)?.[1];
  await host.exec({
    command: 'curl',
    args: ['PATCH', url],
    stdin: JSON.stringify({ description: 'concurrent' }),
  });
  const current = await host.exec({ command: 'curl', args: [url] });
  expect(current.stdout).toContain('concurrent');
  expect(/ETag: ([^\r]+)/.exec(current.stdout)?.[1]).toBe(etag);
  const update = await host.exec({
    command: 'curl',
    args: ['PATCH', '--header', `If-Match: ${etag ?? ''}`, url],
    stdin: JSON.stringify({ description: 'existing description' }),
  });
  expect(update.exitCode).toBe(0);
  expect((await host.exec({ command: 'curl', args: [url] })).stdout).toContain(
    'existing description',
  );
});

it('models unconditional writes and device changes in the instance validator', async () => {
  const host = new FakeLxd();
  const driver = createLxdDriver({ exec: host.exec, project: 'default', canStart: () => true });
  await driver.create('image-a', 'ctr-1');
  const url = 'http://lxd/1.0/instances/ctr-1?project=default';
  const read = await host.exec({ command: 'curl', args: [url] });
  const etag = /ETag: ([^\r]+)/.exec(read.stdout)?.[1];
  expect(etag).toBeDefined();
  const changed = await host.exec({
    command: 'curl',
    args: ['PATCH', url],
    stdin: JSON.stringify({ devices: { disk: { type: 'disk', path: '/x' } } }),
  });
  expect(changed.exitCode).toBe(0);
  const stale = await host.exec({
    command: 'curl',
    args: ['PATCH', '--header', `If-Match: ${etag ?? ''}`, url],
    stdin: JSON.stringify({ config: { 'limits.memory': '123' } }),
  });
  expect(stale.exitCode).toBe(22);
  expect(stale.stdout).toContain('412');
});

it('models LXD refusing pause when stopped and starting a frozen instance', async () => {
  const host = new FakeLxd();
  const driver = createLxdDriver({ exec: host.exec, project: 'default', canStart: () => true });
  await driver.create('image-a', 'ctr-1');
  await expect(driver.pause('ctr-1')).rejects.toThrow();
  await driver.start('ctr-1');
  await driver.pause('ctr-1');
  await driver.start('ctr-1');
  expect((await driver.get('ctr-1'))?.status).toBe('running');
});

it('can pin the same inherited NIC twice after it becomes local', async () => {
  const host = new FakeLxd();
  const driver = createLxdDriver({ exec: host.exec, project: 'default', canStart: () => true });
  await driver.create('image-a', 'ctr-1');
  await driver.pinIPv4('ctr-1', { device: 'eth0', address: '203.0.113.7' });
  await driver.pinIPv4('ctr-1', { device: 'eth0', address: '203.0.113.7' });
  expect(await driver.getPinnedIPv4('ctr-1', 'eth0')).toBe('203.0.113.7');
});
