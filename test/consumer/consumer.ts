import type {
  ApplyRequest,
  ApplyResult,
  PodDriver,
  ParsedApplyRequest,
  ParsedApplyResult,
} from 'container-pods';
import { cpuDeltas as rootDeltas, parseVmStat as rootVm } from 'container-pods';
import { cpuDeltas as subDeltas, parseVmStat as subVm } from 'container-pods/readers';

/** The public method consumes and returns the branded parser-owned records. */
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type ApplyArgument = Assert<Equal<Parameters<PodDriver['apply']>[1], ParsedApplyRequest>>;
export type ApplyReturn = Assert<Equal<ReturnType<PodDriver['apply']>, Promise<ParsedApplyResult>>>;
export const readers = [rootDeltas, subDeltas, rootVm, subVm];
// @ts-expect-error An arbitrary page count may be absent.
export const page: bigint = subVm('').missing;
declare const delta: ReturnType<typeof rootDeltas>;
// @ts-expect-error An arbitrary CPU may be absent.
export const cpu: readonly bigint[] = delta.perCpu.missing;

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
