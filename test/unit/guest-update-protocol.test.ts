/** Counterexamples for incremental acknowledgement and payload decoding. */
import { expect, it } from 'vitest';
import { GuestUpdateFrames } from '../../src/lxd/guest-update-protocol.js';

it('retains truncation and exit evidence in a command acknowledgement', () => {
  const frames = new GuestUpdateFrames();
  expect([...frames.push(Buffer.from('["result",0,"failed",7,null,true]\n'))]).toEqual([
    {
      kind: 'result',
      index: 0,
      status: 'failed',
      exit: { exitCode: 7, signal: null },
      outputTruncated: true,
    },
  ]);
});

it('decodes a time limit acknowledgement as indeterminate', () => {
  const frames = new GuestUpdateFrames();
  expect([
    ...frames.push(Buffer.from('["result",0,"indeterminate","Guest step time limit expired"]\n')),
  ]).toEqual([
    { kind: 'result', index: 0, status: 'indeterminate', reason: 'Guest step time limit expired' },
  ]);
});

it('keeps acknowledgement-shaped payloads separate across arbitrary byte boundaries', () => {
  const frames = new GuestUpdateFrames();
  const bytes = Buffer.from('["result",0,"changed"]\n\0');
  const wire = Buffer.from(
    `${JSON.stringify(['stdout', 0, bytes.toString('base64')])}\n["done"]\n`,
  );
  const observed = [];
  for (const byte of wire) {
    for (const frame of frames.push(Uint8Array.of(byte))) observed.push(frame);
  }
  expect(observed).toEqual([{ kind: 'stdout', index: 0, bytes }, { kind: 'done' }]);
  frames.finish();
});

it('retains earlier complete frames when the transport truncates or garbles a later frame', () => {
  const truncated = new GuestUpdateFrames();
  expect([...truncated.push(Buffer.from('["result",0,"changed"]\n["res'))]).toEqual([
    { kind: 'result', index: 0, status: 'changed' },
  ]);
  expect(() => {
    truncated.finish();
  }).toThrow();

  const garbled = new GuestUpdateFrames();
  const stream = garbled.push(Buffer.from('["done"]\n["stderr",1,"!"]\n'));
  expect(stream.next().value).toEqual({ kind: 'done' });
  expect(() => stream.next()).toThrow();
});

it('refuses an oversized frame even when no newline ever arrives', () => {
  const frames = new GuestUpdateFrames();
  expect(() => [...frames.push(Buffer.alloc(33 * 1024, 65))]).toThrow();
});
