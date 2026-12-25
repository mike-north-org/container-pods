import { inspect } from 'node:util';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import * as rootReaders from 'container-pods';
import * as subReaders from 'container-pods/readers';

it('keeps ABI selection state out of every packaged entry point', async () => {
  const manifest = JSON.parse(
    await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
  ) as {
    exports: Record<string, string | { default: string }>;
  };
  for (const [subpath, target] of Object.entries(manifest.exports)) {
    const entry: unknown =
      typeof target === 'string'
        ? JSON.parse(await readFile(new URL(`../../${target}`, import.meta.url), 'utf8'))
        : await import(subpath === '.' ? 'container-pods' : `container-pods/${subpath.slice(2)}`);
    expect(entry, subpath).not.toHaveProperty('genericAbiMachinePatterns');
  }
});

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
it('constructs the beta Docker provider from the package alone and fences exec before registration', async () => {
  const calls: string[] = [];
  let grants = 0;
  const options: rootReaders.DockerDriverOptions = {
    exec: (req) => {
      const frame = JSON.parse(
        Buffer.from(req.stdin ?? '')
          .subarray(4)
          .toString(),
      ) as { action: string; expected: string };
      calls.push(frame.action, frame.expected);
      const body = Buffer.from(
        JSON.stringify({
          protocol: 1,
          result:
            frame.action === 'run'
              ? { instanceId: 'b'.repeat(64), initPid: 10, startedAt: '2026-01-01T00:00:00Z' }
              : {
                  phase: 'exited',
                  instanceId: 'b'.repeat(64),
                  initPid: 10,
                  execId: 'c'.repeat(64),
                  pid: 11,
                  startedAt: '2026-01-01T00:00:00Z',
                  exitCode: 0,
                  stdout: 'YQ==',
                  stderr: 'Yg==',
                },
        }),
      );
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.length);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '',
        stderr: '',
        stdoutBytes: Buffer.concat([header, body]),
      });
    },
    python: '/python',
    socket: '/socket',
    daemonId: 'daemon',
    dockerd: '/dockerd',
    stateDirectory: '/state',
    namespace: 'test',
    timeoutMs: 1000,
    timeoutSeconds: 1,
    command: 'image',
    stopSignal: 'TERM',
    memorySwap: 'disabled',
    authorize: () => {
      grants++;
      return { local: true, exclusive: true, quiescent: true };
    },
    canStart: () => false,
  };
  const driver: rootReaders.DockerDriver = rootReaders.createDockerDriver(options);
  const shared: rootReaders.PodDriver = driver;
  expect(shared.kind).toBe('docker');
  expect(shared.capabilities()).toEqual(['pause', 'memory-cap']);
  expect(rootReaders.inspectDockerNode).toBeTypeOf('function');
  await expect(shared.export('pod', 'archive')).rejects.toBeInstanceOf(
    rootReaders.DockerUnsupportedError,
  );
  await expect(shared.import('archive', 'pod', 'storage')).rejects.toBeInstanceOf(
    rootReaders.DockerUnsupportedError,
  );
  const expectedInstanceId = 'a'.repeat(64);
  await expect(driver.exec('pod', ['true'], { expectedInstanceId })).rejects.toMatchObject({
    outcome: 'not-applied',
    expectedInstanceId,
    actualInstanceId: 'b'.repeat(64),
  });
  expect(calls).toEqual(['run', expectedInstanceId]);
  expect(grants).toBe(0);
  const result = await driver.exec('pod', ['true']);
  expect(result).toStrictEqual({
    exitCode: 0,
    signal: null,
    stdout: 'a',
    stderr: 'b',
    stdoutBytes: new Uint8Array([97]),
    stderrBytes: new Uint8Array([98]),
  });
  expect(result.stdoutBytes.buffer).not.toBe(result.stderrBytes.buffer);
  for (const bytes of [result.stdoutBytes, result.stderrBytes])
    expect(bytes.buffer.byteLength).toBe(1);
  expect(rootReaders.DockerUncertainExecError.name).toBe('DockerUncertainExecError');
  const cause = Error('private executor text');
  const failure = await rootReaders
    .inspectDockerNode({ ...options, exec: () => Promise.reject(cause) })
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(rootReaders.DockerTransportError);
  expect((failure as Error).cause).toBe(cause);
  expect((failure as Error).message).toBe(
    'Docker node transport failed or returned an invalid receipt',
  );
  expect([inspect(failure), String(failure), JSON.stringify(failure)].join('')).not.toContain(
    cause.message,
  );
  const declarations = await readFile(
    new URL('../../dist/docker-driver.d.ts', import.meta.url),
    'utf8',
  );
  expect(declarations).not.toMatch(
    /dockerLifecycle|dockerObservations|dockerApply|MemorySwap|ReturnType|Parameters/,
  );
});
it('keeps the Docker surface beta and synthetic fixtures private', async () => {
  const report = await readFile(new URL('../../etc/index.api.md', import.meta.url), 'utf8');
  for (const name of [
    'parseDockerTemplate',
    'DockerTemplatePlan',
    'DockerBuildOptions',
    'DockerHookStep',
    'createDockerDriver',
    'inspectDockerNode',
    'DockerDriver',
    'DockerDriverOptions',
    'DockerCreateOptions',
    'DockerForceOptions',
    'DockerExecOptions',
    'DockerExecResult',
    'DockerInspectionOptions',
    'DockerNodeInspection',
    'DockerIndeterminateError',
    'DockerInventoryLimitError',
    'DockerTransportError',
    'DockerUncertainExecError',
    'DockerUnsupportedError',
  ]) {
    expect(report).toMatch(
      new RegExp('// @beta\\nexport (?:interface|class|function|type) ' + name + '\\b'),
    );
  }
  expect(rootReaders).not.toHaveProperty('outcomeOf');
  expect(await import('container-pods/conformance')).not.toHaveProperty('fabricatedConformance');
});
