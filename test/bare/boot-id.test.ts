/** Check the host's boot identity remains plausible across independent readings. */
import { expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { readMacosNode, readNode } from '../../src/readers.js';

it('reports a stable boot UUID', async () => {
  const exec = createLocalExec();
  const read = () => {
    if (process.platform === 'linux') return readNode(exec, { clock: Date.now });
    const python = process.env.BARE_TEST_PYTHON;
    if (!python) throw new Error('BARE_TEST_PYTHON is required');
    return readMacosNode(exec, { python, clock: Date.now });
  };
  const first = await read();
  const second = await read();
  expect(first.bootId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  expect(second.bootId).toBe(first.bootId);
  expect(first.unknowns).not.toContain('bootId');
  expect(second.unknowns).not.toContain('bootId');
});
