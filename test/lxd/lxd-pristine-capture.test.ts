/** Capture the inventory of the daemon freshly installed by the CI job. */
import { writeFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { createLocalExec, type Exec } from '../../src/exec.js';
import { readBootstrapState } from '../../src/lxd/bootstrap-state.js';

it.skipIf(process.env.CONTAINER_PODS_CAPTURE_PRISTINE !== '1')(
  'captures the fresh daemon observation',
  async () => {
    const target = process.env.CONTAINER_PODS_PRISTINE_OUTPUT;
    if (!target) throw new Error('A fixture output path is required');
    const local = createLocalExec();
    const root: Exec = (request) =>
      local({
        ...request,
        command: 'sudo',
        args: ['--', request.command, ...(request.args ?? [])],
      });
    // Freshness comes from the job's purge and install, not assumed inventory values.
    const state = await readBootstrapState(root);
    await writeFile(target, JSON.stringify(state.pristine, null, 2));
    // Preserve the observation for diagnosis even if the store changes the track's series.
    const expectedSeries = process.env.CONTAINER_PODS_LXD_EXPECTED_SERIES;
    if (!expectedSeries) throw new Error('The expected daemon series must be supplied');
    const observation = state.pristine;
    const version =
      typeof observation === 'object' && observation !== null && 'version' in observation
        ? observation.version
        : undefined;
    expect(typeof version === 'string' ? version.split('.').slice(0, 2).join('.') : version).toBe(
      expectedSeries,
    );
  },
);
