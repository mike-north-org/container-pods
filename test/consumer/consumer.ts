import type {
  ApplyRequest,
  ApplyResult,
  PodDriver,
  ParsedApplyRequest,
  ParsedApplyResult,
} from '../../dist/index.js';

/** The public method consumes and returns the branded parser-owned records. */
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type ApplyArgument = Assert<Equal<Parameters<PodDriver['apply']>[1], ParsedApplyRequest>>;
export type ApplyReturn = Assert<Equal<ReturnType<PodDriver['apply']>, Promise<ParsedApplyResult>>>;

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
