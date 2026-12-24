/** Keep Docker diagnostics explicit while the shared boundary owns classification. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { inspect } from 'node:util';
import { wrapMutation, type InvocationBoundary } from '../invocation-boundary.js';
import { withProviderDiagnostic } from '../mutation-error.js';

/** Each invocation owns its Engine message, even across concurrent helpers. */
const diagnostics = new AsyncLocalStorage<{ message?: string }>();

/** Record only the Engine error message extracted by the node helper. @internal */
export function recordEngineMessage(message: string) {
  const current = diagnostics.getStore();
  if (current) current.message = message;
}

/** Read the current invocation's Engine message for a returned setting failure. @internal */
export function engineMessage() {
  return diagnostics.getStore()?.message;
}

/** Classify once and exclude opaque causes and provider text from default printing. @internal */
export function dockerMutation<A extends unknown[], T>(
  name: string,
  operation: (boundary: InvocationBoundary, ...args: A) => Promise<T>,
  owned?: (error: unknown) => error is Error,
) {
  const invoke = wrapMutation(name, operation, owned);
  return async (...args: A) => {
    const details: { message?: string } = {};
    try {
      return await diagnostics.run(details, () => invoke(...args));
    } catch (error) {
      if (error instanceof Error) {
        // Node inspection follows even non-enumerable causes. Never traverse caller content.
        Object.defineProperty(error, inspect.custom, { value: () => error.stack ?? error.message });
        if (details.message !== undefined) {
          withProviderDiagnostic(error, details.message);
          Object.defineProperty(error, 'providerDiagnostic', { enumerable: false });
        }
      }
      throw error;
    }
  };
}
