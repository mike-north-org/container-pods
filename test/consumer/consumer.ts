import type { ApplyRequest, ApplyResult } from '../../dist/index.js';

export const request: ApplyRequest = { nice: { action: 'clear' }, extensions: {} };
export const result: ApplyResult = {};
// @ts-expect-error Extension lookups may be absent even without unchecked index checking.
export const action: string = request.extensions?.missing.action;
declare const extensions: NonNullable<ApplyRequest['extensions']>;
declare const outcomes: NonNullable<ApplyResult['extensions']>;
// @ts-expect-error Request entries can be absent.
export const entry: NonNullable<NonNullable<ApplyRequest['extensions']>[string]> =
  extensions.missing;
// @ts-expect-error Result entries can be absent.
export const outcome: NonNullable<NonNullable<ApplyResult['extensions']>[string]> =
  outcomes.missing;
