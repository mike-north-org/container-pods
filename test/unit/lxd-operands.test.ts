import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { Exec, ExecRequest } from '../../src/exec.js';

it('rejects flag-like and malformed images without invoking the node', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  };
  const driver = createLxdDriver({ exec, project: 'default', canStart: () => true });
  for (const image of ['', '--help', 'a\nb', 'a\u0000b']) {
    await expect(driver.launch(image, 'ctr-1')).rejects.toThrow();
    await expect(driver.create(image, 'ctr-1')).rejects.toThrow();
  }
  expect(calls).toHaveLength(0);
});

it('accepts spaces inside an image alias as one operand', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  };
  const driver = createLxdDriver({ exec, project: 'default', canStart: () => true });
  await driver.launch('ubuntu dev', 'ctr-1');
  expect(calls[0]?.args?.slice(-2)).toEqual(['ubuntu dev', 'ctr-1']);
});

it('terminates option parsing before image and name operands', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  };
  const driver = createLxdDriver({ exec, project: 'default', canStart: () => true });
  await driver.launch('images:example', 'ctr-1');
  await driver.create('images:example', 'ctr-1');
  expect(calls.map((call) => call.args?.slice(4))).toEqual([
    ['launch', '--', 'images:example', 'ctr-1'],
    ['init', '--', 'images:example', 'ctr-1'],
  ]);
});
