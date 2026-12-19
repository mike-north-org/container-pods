/** Execute a single bootstrap request in the privileged host process. */
import { readFileSync } from 'node:fs';
import { createLocalExec } from '../exec.js';
import { selectBootstrapBaseline } from './bootstrap-baselines.js';
import { readBootstrapState } from './bootstrap-state.js';
import { executeBootstrapWorker } from './bootstrap-worker.js';

const exec = createLocalExec();
const input = readFileSync(0, 'utf8');
void executeBootstrapWorker(input, exec, selectBootstrapBaseline, () =>
  readBootstrapState(exec),
).then(
  (output) => {
    process.stdout.write(output);
  },
  () => {
    process.exitCode = 1;
  },
);
