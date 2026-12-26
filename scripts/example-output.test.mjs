/** The example's line protocol must report all observed outcomes. */
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { validateExampleOutput } from './example-output.mjs';

const valid = `base-image=${'a'.repeat(64)}\nrunning\nmemory=enforced\ncpu=enforced\nmemory.max=268435456\ncpu.weight=500\nnode-memory=1024\npod-memory=256\npod-cpu=5\nstopped\nremoved\n`;
test('accepts complete observations and rejects missing or invalid outcomes', () => {
  assert.doesNotThrow(() => validateExampleOutput(valid));
  assert.doesNotThrow(() => validateExampleOutput(valid, 'lxd', 'linux', 'a'.repeat(64)));
  assert.throws(() => validateExampleOutput(valid, 'lxd', 'linux', 'b'.repeat(64)));
  for (const invalid of [
    valid.replace('running\n', ''),
    valid.replace(`base-image=${'a'.repeat(64)}\n`, ''),
    valid.replace('base-image=', 'base-image=bad'),
    valid.replace('cpu=enforced', 'cpu=configured-only'),
    valid.replace('memory.max=268435456', 'memory.max=536870912'),
    valid.replace('cpu.weight=500', 'cpu.weight=100'),
    valid.replace('cpu.weight=500\n', ''),
    valid.replace('pod-memory=256', 'pod-memory=unknown'),
    valid.replace('removed\n', ''),
  ]) {
    assert.throws(() => validateExampleOutput(invalid));
  }
});

test('validates bare observations and rejects missing or incorrect values', () => {
  const bare =
    'inspection=ok\nrunning\nnice=enforced\ncommand=19\nhello=hello from a bare pod\nnode-memory=1024\nboot-id=12345678-1234-1234-1234-123456789abc\npod-disk=4096\nstopped\nremoved\n';
  assert.doesNotThrow(() => validateExampleOutput(bare, 'bare', 'linux'));
  const mac = bare.replace('command=19\n', 'command=19\nbackground=1\n');
  assert.doesNotThrow(() => validateExampleOutput(mac, 'bare', 'darwin'));
  assert.throws(() => validateExampleOutput(bare, 'bare', 'darwin'));
  assert.throws(() =>
    validateExampleOutput(mac.replace('background=1', 'background=0'), 'bare', 'darwin'),
  );
  for (const invalid of [
    bare.replace('inspection=ok', 'inspection=unknown'),
    bare.replace('nice=enforced', 'nice=configured-only'),
    bare.replace('command=19', 'command=20'),
    bare.replace('hello=hello from a bare pod\n', ''),
    bare.replace('hello=hello from a bare pod', 'hello=wrong'),
    bare.replace('hello=hello from a bare pod\n', 'hello=hello from a bare pod\r\n'),
    bare.replace('boot-id=12345678-1234-1234-1234-123456789abc\n', ''),
    bare.replace('pod-disk=4096', 'pod-disk=unknown'),
    bare.replace('removed\n', ''),
  ]) {
    assert.throws(() => validateExampleOutput(invalid, 'bare', 'linux'));
  }
});

test('validates template observations and rejects a skipped command', () => {
  const output =
    'create=ok\napply=ok\nstart=ok\nuser=ok\nonCreateCommand=0 hello from the folder\npostCreateCommand=0 hello from a template\nremoved\n';
  assert.doesNotThrow(() => validateExampleOutput(output, 'bare-template'));
  assert.throws(() =>
    validateExampleOutput(
      output.replace('postCreateCommand=0 hello from a template\n', ''),
      'bare-template',
    ),
  );
});
