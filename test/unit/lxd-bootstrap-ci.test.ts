/** Both live bootstrap jobs exercise the same supported daemon series. */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

it.each(['lxd-baseline-observation', 'lxd-bootstrap'])(
  '%s installs the supported tracks and supplies the expected series to its live test',
  (jobName) => {
    const workflow: unknown = parse(
      readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'),
    );
    expect(workflow).toHaveProperty(
      ['jobs', jobName, 'strategy', 'matrix', 'include'],
      [
        { channel: '5.21/stable', series: '5.21' },
        { channel: '6/stable', series: '6.10' },
      ],
    );
    expect(workflow).toHaveProperty(
      ['jobs', jobName, 'steps'],
      expect.arrayContaining([
        expect.objectContaining({
          env: expect.objectContaining({
            CONTAINER_PODS_LXD_EXPECTED_SERIES: '${{ matrix.series }}',
          }) as unknown,
        }),
      ]),
    );
  },
);
