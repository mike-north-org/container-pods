import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import * as rootReaders from 'container-pods';
import * as subReaders from 'container-pods/readers';

it('exports source readers from both entry points', () => {
  for (const name of ['observeProcStat', 'readNodeSources', 'readContainerEvidence'] as const) {
    expect(rootReaders[name]).toBe(subReaders[name]);
    expect(rootReaders[name]).toBeTypeOf('function');
  }
});
import {
  bareMacosBackground,
  BareAdmissionError,
  BareExecutorError,
  BareJournalError,
  BareLockError,
  BarePythonVersionError,
  BareSettingError,
  BareStorageError,
  BareUnsupportedError,
  createBareLinuxDriver,
  createBareMacosDriver,
} from 'container-pods';

it('publishes the portable conformance entrypoint', async () => {
  const manifest: unknown = JSON.parse(
    await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
  );
  expect(manifest).toMatchObject({
    exports: {
      './conformance': { types: './dist/conformance.d.ts', default: './dist/conformance.js' },
      './process': { types: './dist/process.d.ts', default: './dist/process.js' },
    },
  });
});

it('exports both bare providers, their refusals and the background setting from the package root', () => {
  expect(createBareLinuxDriver).toBeTypeOf('function');
  expect(createBareMacosDriver).toBeTypeOf('function');
  expect(BareAdmissionError.prototype).toBeInstanceOf(Error);
  expect(BareExecutorError.prototype).toBeInstanceOf(Error);
  expect(BareJournalError.prototype).toBeInstanceOf(Error);
  expect(BarePythonVersionError.prototype).toBeInstanceOf(Error);
  expect(BareSettingError.prototype).toBeInstanceOf(Error);
  expect(BareStorageError.prototype).toBeInstanceOf(Error);
  expect(BareUnsupportedError.prototype).toBeInstanceOf(Error);
  expect(bareMacosBackground).toBe('darwinBackground');
  expect(BareLockError).toBeTypeOf('function');
});
