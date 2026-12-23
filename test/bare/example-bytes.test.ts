/** The example's actual guest probe must preserve image bytes, including CRLF. */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { bareProbe } from '../../examples/bare.js';
import {
  createBareLinuxDriver,
  createBareMacosDriver,
  createLocalExec,
  parseApplyRequest,
} from '../../src/index.js';

it('exposes CRLF from the copied workspace without translating it', async () => {
  const python = process.env.BARE_TEST_PYTHON;
  if (!python) throw new Error('BARE_TEST_PYTHON is required');
  const root = await mkdtemp(join(tmpdir(), 'example-bytes-'));
  const image = join(root, 'image');
  const macos = process.platform === 'darwin';
  const driver = (macos ? createBareMacosDriver : createBareLinuxDriver)({
    exec: createLocalExec(),
    python,
    root,
    startFence: () => true,
  });
  try {
    await mkdir(image);
    await writeFile(join(image, 'hello.txt'), 'hello from a bare pod\r\n');
    await driver.launch(image, 'example-bytes');
    const settings = parseApplyRequest({
      nice: { action: 'set', value: 19 },
      ...(macos ? { extensions: { darwinBackground: { action: 'set', value: true } } } : {}),
    });
    if (!settings.ok) throw new Error(settings.error);
    await driver.apply('example-bytes', settings.value);
    const result = await driver.exec('example-bytes', [python, '-c', bareProbe(macos)]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      macos ? '19\n1\nhello from a bare pod\r\n' : '19\nhello from a bare pod\r\n',
    );
  } finally {
    try {
      if (await driver.get('example-bytes')) await driver.forceRemove('example-bytes');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
