import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { FakeLxd } from '../support/fake-lxd.js';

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
