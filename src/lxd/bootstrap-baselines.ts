/** Version-specific pristine observations accepted for initialization. */
const baselines: Readonly<Record<string, unknown>> = Object.freeze({});

/** Return a trusted baseline only for an explicitly recognized daemon version. */
export function selectBootstrapBaseline(observation: unknown): unknown {
  if (
    typeof observation !== 'object' ||
    observation === null ||
    !('version' in observation) ||
    typeof observation.version !== 'string'
  )
    return undefined;
  return Object.hasOwn(baselines, observation.version) ? baselines[observation.version] : undefined;
}
