/** Exercise byte streaming against the CI daemon through a local transport. */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createLocalExec, createLxdDriver, type StreamingExec } from '../../src/index.js';

const exec = createLocalExec();
const name = `ctp-stream-${randomBytes(4).toString('hex')}`;
const image = process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04';

const stream: StreamingExec = async (request, sink) => {
  const child = spawn(request.command, request.args ?? [], { stdio: 'pipe' });
  child.stdin.on('error', () => undefined);
  child.stdin.end(request.stdin);
  const relay = async (channel: 'stdout' | 'stderr', source: typeof child.stdout) => {
    for await (const chunk of source) await sink(channel, new Uint8Array(chunk as Buffer));
  };
  const closed = once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>;
  const [result] = await Promise.all([
    closed,
    relay('stdout', child.stdout),
    relay('stderr', child.stderr),
  ]);
  return { exitCode: result[0], signal: result[1] };
};

beforeAll(async () => {
  const result = await exec({ command: 'lxc', args: ['launch', image, name] });
  expect(result.exitCode).toBe(0);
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
  const chunks: number[] = [];
  let finished = false;
  let outputReceived: () => void = () => undefined;
  const output = new Promise<void>((resolve) => {
    outputReceived = resolve;
  });
  const execution = driver
    .execStream(
      name,
      ['sh', '-c', 'cat; sleep 5'],
      { stdin: new Uint8Array([0, 255, 13, 10]) },
      (_channel, bytes) => {
        outputReceived();
        chunks.push(...bytes);
      },
    )
    .then((value) => {
      finished = true;
      return value;
    });
  await Promise.race([
    output,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => {
        reject(new Error('Output was not streamed'));
      }, 3000),
    ),
  ]);
  expect(finished).toBe(false);
  const result = await execution;
  expect(result.exitCode).toBe(0);
  expect(chunks).toEqual([0, 255, 13, 10]);
});
