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
    ],
  },
});
