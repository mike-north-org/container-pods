import type { ApplyResult, SettingRequest } from '../src/index.js';
import type { ApplyRequest } from '../src/index.js';

// @ts-expect-error An extension entry cannot be undefined.
export const invalidRequest: ApplyRequest = { custom: undefined };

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
