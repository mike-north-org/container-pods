import { expect, it } from 'vitest';
import { BareSettingError, BareUnsupportedError } from '../../src/bare/error.js';

it('identifies the setting that prevented command admission', () => {
  const error = new BareSettingError('nice');
  expect(error).toBeInstanceOf(Error);
  expect(error.name).toBe('BareSettingError');
  expect(error.setting).toBe('nice');
  expect(error.message).toContain('nice');
});

it('identifies an unsupported operation', () => {
  const error = new BareUnsupportedError('pause');
  expect(error).toBeInstanceOf(Error);
  expect(error.operation).toBe('pause');
  expect(error.message).toContain('pause');
});
