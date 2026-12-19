/** Version-specific pristine observations accepted for initialization. */
import { pristine521, pristine610 } from './bootstrap-fixtures.js';

const baselines: Readonly<Record<string, unknown>> = Object.freeze({
  '5.21': pristine521,
  '6.10': pristine610,
});

/** Return a trusted baseline only for an explicitly recognized daemon version. */
export function selectBootstrapBaseline(observation: unknown): unknown {
  if (
    typeof observation !== 'object' ||
    observation === null ||
    !('version' in observation) ||
    typeof observation.version !== 'string'
  )
    return undefined;
  const match = /^(\d+\.\d+)\.\d+$/.exec(observation.version);
  const series = match?.[1];
  return series && Object.hasOwn(baselines, series) ? baselines[series] : undefined;
}
