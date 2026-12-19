/** Exercise byte streaming against the CI daemon through a local transport. */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createLocalExec, createLxdDriver } from '../../src/index.js';
import { stream } from '../stream-transport.js';
import { StreamDiagnostics } from '../stream-diagnostics.js';

const exec = createLocalExec();
const name = `ctp-stream-${randomBytes(4).toString('hex')}`;
const image = process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04';
// The guest root filesystem is not replaced by a boot-time temporary mount.
const markerDirectory = `/${name}`;
const marker = `${markerDirectory}/release`;

beforeAll(async () => {
  const result = await exec({ command: 'lxc', args: ['launch', image, name] });
  expect(result.exitCode).toBe(0);
  // Degraded still means systemd has completed its startup jobs.
  const boot = await exec({
    command: 'lxc',
    args: ['exec', name, '--', 'timeout', '120', 'systemctl', 'is-system-running', '--wait'],
  });
  expect(boot.stdout.trim(), `Guest boot failed: ${boot.stderr}`).toMatch(/^(running|degraded)$/);
  const directory = await exec({
    command: 'lxc',
    args: ['exec', name, '--', 'mkdir', markerDirectory],
  });
  expect(directory.exitCode).toBe(0);
});
afterAll(async () => {
  await exec({ command: 'lxc', args: ['delete', '--force', name] });
});

it('preserves input bytes and delivers output before exit', async () => {
  const driver = createLxdDriver({
    exec,
    streamingExec: stream,
    project: 'default',
    canStart: () => true,
  });
  const chunks: Record<'stdout' | 'stderr', number[]> = { stdout: [], stderr: [] };
  const diagnostics = new StreamDiagnostics(performance.now());
  let finished = false;
  let outputReceived: () => void = () => undefined;
  const output = new Promise<void>((resolve) => {
    outputReceived = resolve;
  });
  const execution = driver
    .execStream(
      name,
      [
        'sh',
        '-c',
        'cat; printf "\\377\\000" >&2; n=0; while [ ! -f "$1" ]; do n=$((n+1)); [ "$n" -lt 300 ] || exit 1; sleep .1; done',
        'sh',
        marker,
      ],
      { stdin: new Uint8Array([0, 255, 13, 10]) },
      (channel, bytes) => {
        diagnostics.chunk(channel, bytes, performance.now());
        chunks[channel].push(...bytes);
        if (chunks.stdout.length >= 4 && chunks.stderr.length >= 2) outputReceived();
      },
    )
    .then((value) => {
      finished = true;
      diagnostics.finished(value, performance.now());
      return value;
    });
  // Observe rejection immediately, including when the output deadline wins the race.
  void execution.catch(() => undefined);
  try {
    await Promise.race([
      (async () => {
        await Promise.race([
          output,
          execution.then(() => {
            throw new Error('Guest exited before all expected output arrived');
          }),
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => {
              reject(new Error('Output was not streamed'));
            }, 30000).unref(),
          ),
        ]);
        expect(finished).toBe(false);
        diagnostics.releaseStarted(performance.now());
        const release = await driver.exec(name, ['touch', marker]);
        diagnostics.releaseFinished(performance.now(), {
          exitCode: release.exitCode,
          signal: release.signal,
        });
        expect(release.exitCode).toBe(0);
        const result = await execution;
        expect(result.exitCode).toBe(0);
        expect(chunks).toEqual({ stdout: [0, 255, 13, 10], stderr: [255, 0] });
        const buffered = await driver.exec(name, ['od', '-An', '-tx1'], {
          stdin: new Uint8Array([0, 255, 13, 10]),
        });
        expect(buffered.exitCode).toBe(0);
        expect(buffered.stdout.trim()).toBe('00 ff 0d 0a');
      })(),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => {
          reject(new Error('Streaming test deadline exceeded'));
        }, 37000).unref();
      }),
    ]);
  } catch (error) {
    throw new Error(`Streaming test failed: ${String(error)}\n${diagnostics.report()}`, {
      cause: error,
    });
  }
}, 40000);
