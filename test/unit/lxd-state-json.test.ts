/** State verification must ignore nested lookalike fields and reject ambiguity. */
import { expect, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { stateJsonAwk } from '../../src/lxd/state-json.js';

it.each([
  ['{"metadata":{"status":"Running","pid":1234}}', 0],
  [
    '{"type":"sync","status":"Success","metadata":{"status":"Running","pid":1234,"network":{"eth0":{"status":"up","pid":12}},"list":[1,true,null]}}',
    0,
  ],
  ['{"metadata":{"status":"Stopped","pid":1234},"other":{"status":"Running"}}', 1],
  ['{"metadata":{"status":"Running","pid":1235},"other":{"pid":1234}}', 1],
  ['{"metadata":{"status":"Running","pid":1234,"pid":1234}}', 1],
  ['{"metadata":{"status":"Running","pid":1234,"pid":{}}}', 1],
  ['{"metadata":{"status":"Running","status":{},"pid":1234}}', 1],
  [
    '{"metadata":{"status":"Running","pid":1234},"meta\\u0064ata":{"status":"Stopped","pid":1234}}',
    1,
  ],
  ['{"metadata":{"status":"Running","pid":1234}', 1],
  ['{"metadata":{"status":"Running","pid":1234},"other":"\\q"}', 1],
  ['{"metadata":{"status":"Running","pid":1234},"other":"\\u12zz"}', 1],
  ['{"metadata":{"status":"Running","pid":1234},"other":"raw\nnewline"}', 1],
])('checks only unambiguous instance metadata: %s', async (json, code) => {
  const result = await createLocalExec()({
    command: 'awk',
    args: ['-v', 'pid=1234', stateJsonAwk],
    stdin: json,
  });
  expect(result.exitCode).toBe(code);
});
