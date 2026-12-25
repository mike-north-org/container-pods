import type { ApplyResult, SettingRequest } from '../src/index.js';
import type { ApplyRequest } from '../src/index.js';
import { isApplyResultForRequest } from '../src/index.js';
import { outcomeOf } from '../src/settings.js';

// @ts-expect-error Browser DOM globals are not part of the library's Node type environment.
export type BrowserDocument = typeof document;

// @ts-expect-error Extensions belong in their own namespace.
export const invalidRequest: ApplyRequest = { custom: { action: 'clear' } };

declare const request: ApplyRequest;
declare const rawResult: ApplyResult;
// @ts-expect-error Coverage requires parsed values.
isApplyResultForRequest(rawResult, request);
// @ts-expect-error Lookup requires a parsed result.
outcomeOf(rawResult, 'nice');

const invalidClear = { action: 'clear' as const, value: 1 };
// @ts-expect-error Clear cannot carry a value, including through a variable.
export const clear: SettingRequest<number> = invalidClear;
// @ts-expect-error Leave cannot carry a value.
export const leave: SettingRequest<number> = { action: 'leave', value: 1 };
// @ts-expect-error Set must carry a defined value even for the default type.
export const set: SettingRequest = { action: 'set', value: undefined };
declare const result: ApplyResult;
// @ts-expect-error A result lookup may be absent without noUncheckedIndexedAccess.
export const status: string = result.cpuWeight.status;
