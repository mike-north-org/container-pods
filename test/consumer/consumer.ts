import type { ApplyRequest, ApplyResult } from '../../dist/index.js';

export const request: ApplyRequest = { nice: { action: 'clear' }, extensions: {} };
export const result: ApplyResult = {};
// @ts-expect-error Extension lookups may be absent even without unchecked index checking.
export const action: string = request.extensions?.missing.action;
