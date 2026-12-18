export type { Exec, ExecRequest, ExecResult } from './exec.js';
export { createLocalExec } from './exec.js';
export type {
  Settings,
  SettingRequest,
  SettingResult,
  ApplyRequest,
  ApplyResult,
} from './settings.js';
export {
  isSettings,
  isSettingRequest,
  isSettingResult,
  isApplyRequest,
  isApplyResultForRequest,
  outcomeOf,
} from './settings.js';
