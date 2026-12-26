import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        // Requires a systemd system manager and passwordless sudo.
        test: {
          name: 'systemd',
          include: ['test/systemd/**/*.test.ts'],
          environment: 'node',
          testTimeout: 30_000,
        },
      },
      {
        // Needs a working `lxc` client talking to a local LXD daemon.
        // Run with `npm run test:lxd`; CI runs it in its own job.
        test: {
          name: 'lxd',
          include: ['test/lxd/**/*.test.ts'],
          environment: 'node',
          testTimeout: 300_000,
          hookTimeout: 300_000,
          fileParallelism: false,
        },
      },
      {
        // Isolate Engine access from unit tests and the other live providers.
        test: {
          name: 'docker',
          include: ['test/docker/**/*.test.ts'],
          environment: 'node',
          testTimeout: 30_000,
          fileParallelism: false,
        },
      },
      ...['macos', 'linux'].map((platform) => ({
        test: {
          name: `bare-${platform}`,
          include: [
            `test/bare/${platform}-conformance.test.ts`,
            'test/bare/boot-id.test.ts',
            'test/bare/inspect.test.ts',
            'test/bare/example-bytes.test.ts',
            'test/bare/template.test.ts',
            ...(platform === 'macos' ? ['test/bare/macos-reader.test.ts'] : []),
          ],
          environment: 'node',
          testTimeout: 30_000,
        },
      })),
    ],
  },
});
