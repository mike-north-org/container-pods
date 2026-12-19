import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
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
  convergeTemplate,
  createBareLinuxDriver,
  createBareMacosDriver,
  bootstrapLxd,
  LxdOperationObservationError,
  LxdInventoryError,
  LxdInstanceNotFoundError,
  LxdWrongInstanceTypeError,
  updateGuest,
} from 'container-pods';

it('exports existing-guest template convergence from the package root', () => {
  expect(convergeTemplate).toBeTypeOf('function');
});

it('exports the ordered guest updater from the package root', () => {
  expect(updateGuest).toBeTypeOf('function');
});

it('exports exact lookup errors', () => {
  expect(new LxdInventoryError('ambiguous')).toBeInstanceOf(Error);
  expect(new LxdInstanceNotFoundError('example', 'default')).toBeInstanceOf(Error);
  expect(new LxdWrongInstanceTypeError('example', 'default', 'virtual-machine')).toBeInstanceOf(
    Error,
  );
});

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

it('exports the local LXD bootstrap function from the package root', () => {
  expect(bootstrapLxd).toBeTypeOf('function');
});

it('includes the host worker alongside the package output', async () => {
  const worker = await readFile(
    new URL('../../dist/lxd/bootstrap-worker.cjs', import.meta.url),
    'utf8',
  );
  expect(worker).toContain('executeBootstrapWorker');
});

it('exports operation observation errors', () => {
  expect(new LxdOperationObservationError('read-failed')).toBeInstanceOf(Error);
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
