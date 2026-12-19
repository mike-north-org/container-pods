/** Verify that failure reports retain binary evidence and event timing. */
import { expect, it } from 'vitest';
import { StreamDiagnostics } from '../stream-diagnostics.js';

it('reports each decoded chunk, raw bytes, timing, and termination', () => {
  const d = new StreamDiagnostics(100);
  d.chunk('stdout', new Uint8Array([0, 255]), 112);
  d.chunk('stderr', new Uint8Array([65]), 115);
  d.releaseStarted(120);
  d.releaseFinished(125, { exitCode: 0, signal: null });
  d.finished({ exitCode: 1, signal: null }, 130);
  const report = d.report();
  expect(report).toContain('"decoded":"\\u0000�"');
  expect(report).toContain('"bytes":[0,255]');
  expect(report).toContain('"firstOutputMs":12');
  expect(report).toContain('"releaseStartedMs":20');
  expect(report).toContain('"releaseFinishedMs":25');
  expect(report).toContain('"exitCode":1');
  expect(report).toContain('"signal":null');
});

it('identifies events and termination that have not been observed', () => {
  const report = new StreamDiagnostics(0).report();
  expect(report).toContain('"firstOutputMs":null');
  expect(report).toContain('"releaseStartedMs":null');
  expect(report).toContain('"termination":null');
});
