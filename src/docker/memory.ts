/** Independent parser-owned outcomes for Docker resource changes. */
import { isPodName } from '../pod-name.js';
import type { PodDriver, PodIdentityOptions } from '../pod-driver.js';
import { dockerMutation, engineMessage } from './mutation.js';
import {
  parseDriverResult,
  isApplyResultForRequest,
  parseApplyResult,
  type SettingResult,
} from '../settings.js';
import { expected, bindScope, requireAuthority, type Scope } from './scope.js';
import {
  isExecutorRejection,
  mutationCheckpoint,
  finalizeMutationFailure,
} from '../invocation-boundary.js';
import { dispatch, option } from './transport.js';

/** Combined memory and swap bytes, unrestricted swap or no memory updates. @internal */
export type MemorySwap = number | 'unlimited' | 'disabled';

/** Snapshot before any grant callback. No implicit doubling of a memory limit. @internal */
export function swapOption(input: object): MemorySwap {
  const value = option(input, 'memorySwap');
  if (
    value === 'unlimited' ||
    value === 'disabled' ||
    (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
  )
    return value;
  throw TypeError('Invalid Docker memory and swap total');
}

const unsupported: SettingResult = {
  status: 'unsupported',
  reason: 'Unsupported Docker setting or memory arrangement',
};

/** Fixed diagnostics never interpolate helper output or unrelated Engine response data. */
function evidence(receipt: unknown): SettingResult {
  switch (receipt) {
    case 'unsupported':
      return unsupported;
    case 'conflict':
      return { status: 'conflict', reason: 'Docker memory target changed before update' };
    case 'enforced':
      return { status: 'enforced' };
    case 'stored':
      return {
        status: 'configured-only',
        reason: 'Docker memory pair stored without live verification',
      };
    case 'preflight':
      return { status: 'failed', error: 'Docker memory update not applied' };
    case 'contradiction':
      return { status: 'failed', error: 'Docker memory pair stored but live limits disagree' };
    case 'persistence':
      return {
        status: 'failed',
        error: 'Docker memory pair not verified after update. Changes may remain',
      };
    case 'uncertain-stored':
      return {
        status: 'failed',
        error: 'Docker memory update indeterminate despite matching stored limits',
      };
    default:
      return { status: 'failed', error: 'Docker memory update indeterminate' };
  }
}

/**
 * Only memoryMax set can write. The caller owns all writers and must reconcile
 * uncertain effects before granting further writes. Lowering limits can trigger
 * OOM. Maintain stable socket and state-directory authority. Even a full ID
 * can fall back to name lookup in the Engine, so exclusion of outside writers
 * is essential. Live enforcement describes one observed run only.
 * If an outside writer violates this exclusion and no update was sent, the
 * distinction between unsupported, failed and conflict is best effort.
 * Unsupported numeric requests can be rejected before selecting a pod.
 * Supply expectedInstanceId when applying changes prepared for a prior selection.
 * Every write requires explicit system.slice placement and delegated controls
 * for the next start, since init may exit before the Engine applies the pair.
 * Live evidence requires a pidfd proving init survived the controller reads.
 * An empty parent cannot prove placement under daemon-wide overrides.
 * Failed updates may include the Engine error message as a non-enumerable, untrusted providerDiagnostic. Authorization exceptions remain available as cause.
 * After ambiguity, establish quiescence and renew authority before explicitly
 * reapplying the same pair with expectedInstanceId. This is another write.
 * Only enforced confirms both stored and live limits. get cannot verify them.
 * A fixed combined total changes the swap allowance as memory changes.
 * @internal
 */
export function dockerApply(
  input: Scope & { memorySwap: MemorySwap },
): (
  ...args: [...Parameters<PodDriver['apply']>, options?: PodIdentityOptions]
) => ReturnType<PodDriver['apply']> {
  const { connection, base, authorize } = bindScope(input);
  const memorySwap = swapOption(input);
  async function update(name: string, memory: number, id?: string): Promise<SettingResult> {
    if (
      memorySwap === 'disabled' ||
      memory < 6 * 1024 * 1024 ||
      (typeof memorySwap === 'number' && memorySwap < memory)
    )
      return unsupported;
    try {
      requireAuthority(authorize, name, base.dockerd);
    } catch (error) {
      if (isExecutorRejection(error)) throw error;
      return unsupported;
    }
    const checkpoint = mutationCheckpoint();
    try {
      const receipt = await dispatch(connection, {
        ...base,
        name,
        action: 'memory',
        memory,
        memorySwap,
        expected: id,
      });
      const providerDiagnostic = engineMessage();
      if (providerDiagnostic === undefined) return evidence(receipt);
      // Only an unacknowledged POST can carry an Engine error.
      if (receipt !== 'uncertain' && receipt !== 'uncertain-stored' && receipt !== 'persistence')
        return evidence(null);
      const failure = evidence(receipt);
      return failure.status === 'failed' ? { ...failure, providerDiagnostic } : evidence(null);
    } catch (error) {
      // Preserve caller diagnostics privately through the invocation boundary.
      if (isExecutorRejection(error)) throw error;
      return evidence(
        finalizeMutationFailure(error, checkpoint).outcome === 'not-applied' ? 'preflight' : null,
      );
    }
  }
  return dockerMutation('docker.apply', async (_boundary, name, request, o) => {
    const id = expected(o);
    if (!isPodName(name)) throw TypeError('Invalid Docker name');
    // The shared matcher verifies parser ownership before reading either record.
    const empty = parseApplyResult({});
    if (!empty.ok) throw Error(empty.error);
    if (isApplyResultForRequest(empty.value, request)) return empty.value;
    const outcomes: Record<string, unknown> = {};
    for (const key of ['cpuWeight', 'nice', 'memoryMax'] as const) {
      const change = request[key];
      if (change && change.action !== 'leave')
        outcomes[key] =
          key === 'memoryMax' && change.action === 'set'
            ? await update(name, change.value, id)
            : unsupported;
    }
    const extensions = Object.entries(request.extensions ?? {}).filter(
      ([, v]) => v?.action !== 'leave',
    );
    if (extensions.length)
      outcomes.extensions = Object.fromEntries(extensions.map(([key]) => [key, unsupported]));
    const result = parseDriverResult(outcomes, true);
    if (!result.ok || !isApplyResultForRequest(result.value, request))
      throw Error('Invalid Docker setting outcomes');
    return result.value;
  });
}
