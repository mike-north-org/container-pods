/** Guard the published lookup documentation and the VM job's capability gate. */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('documents the exact lookup error and visibility contracts', () => {
  const source = readFileSync('src/lxd-driver.ts', 'utf8');
  for (const method of ['get', 'requireInstance']) {
    const match = source
      .match(new RegExp(`/\\*\\*([^*]|\\*(?!/))*\\*/\\s*async ${method}\\(`, 'g'))
      ?.at(-1);
    expect(match).toContain('LxdWrongInstanceTypeError');
    expect(match).toContain('LxdInventoryError');
    expect(match).toContain('permissions');
    if (method === 'requireInstance') expect(match).toContain('LxdInstanceNotFoundError');
  }
});

it('gates the VM test on the authenticated daemon capability', () => {
  const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
  const job = workflow.split('  lxd-vm:')[1]?.split('  bare-macos:')[0] ?? '';
  const setup = job.indexOf('sudo lxd init --auto');
  const capability = job.indexOf('lxc query /1.0 | jq -e');
  const test = job.indexOf('Test stopped VM observation');
  expect(setup).toBeGreaterThanOrEqual(0);
  expect(capability).toBeGreaterThan(setup);
  expect(test).toBeGreaterThan(capability);
  expect(job).toContain('.environment.instance_types | index("virtual-machine") != null');
});
