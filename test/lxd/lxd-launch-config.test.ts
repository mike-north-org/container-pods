/** Verify initial config survives a lost client reply on supported LXD releases. */
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { createLocalExec, createLxdDriver, LxdCreateIndeterminateError } from '../../src/index.js';

const local = createLocalExec();
const image = process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04';

it.each(['create', 'launch'] as const)(
  'retains initial literal config after lost %s reply',
  async (operation) => {
    const name = `ctp-config-${randomBytes(4).toString('hex')}`;
    const config = { 'user.marker': 'line=one\n[true]: yes\u007f\u0085next' };
    const driver = createLxdDriver({
      project: 'default',
      canStart: () => true,
      exec: async (request) => {
        const result = await local(request);
        if (result.exitCode === 0) throw new Error('reply lost');
        return result;
      },
    });
    try {
      await expect(driver[operation](image, name, { config })).rejects.toBeInstanceOf(
        LxdCreateIndeterminateError,
      );
      const result = await local({
        command: 'lxc',
        args: ['query', `/1.0/instances/${name}?project=default`],
      });
      expect(result.exitCode).toBe(0);
      expect(
        (JSON.parse(result.stdout) as { config: Record<string, string> }).config['user.marker'],
      ).toBe(config['user.marker']);
      expect((JSON.parse(result.stdout) as { status: string }).status).toBe(
        operation === 'create' ? 'Stopped' : 'Running',
      );
    } finally {
      await local({ command: 'lxc', args: ['--project', 'default', 'delete', '--force', name] });
    }
  },
  180_000,
);
