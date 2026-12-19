/** A daemon version is recognized only by an explicit baseline entry. */
import { expect, it } from 'vitest';
import { selectBootstrapBaseline } from '../../src/lxd/bootstrap-baselines.js';

it.each([{ version: 'toString' }, { version: '__proto__' }, { version: '999.0' }, {}, null])(
  'does not recognize unlisted or malformed versions',
  (value) => {
    expect(selectBootstrapBaseline(value)).toBeUndefined();
  },
);
