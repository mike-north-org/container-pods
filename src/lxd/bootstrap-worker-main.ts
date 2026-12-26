/** Execute a single bootstrap request in the privileged host process. */
import { readFileSync } from 'node:fs';
import { createLocalExec } from '../exec.js';
import { selectBootstrapBaseline } from './bootstrap-baselines.js';
import { readBootstrapState } from './bootstrap-state.js';
import { executeBootstrapWorker } from './bootstrap-worker.js';

const exec = createLocalExec();
const termination = new AbortController();
process.once('SIGTERM', () => {
  termination.abort();
});
const input = readFileSync(0, 'utf8');
void executeBootstrapWorker(
  input,
  exec,
  selectBootstrapBaseline,
  (boundedExec) => readBootstrapState(boundedExec),
  termination.signal,
).then(
  (output) => {
    // A signalled child can retain pipes indefinitely; the report must be flushed
    // before the worker exits and releases the lock held by its parent.
    process.stdout.write(output, () => process.exit(0));
  },
  () => {
    process.exit(1);
  },
);
