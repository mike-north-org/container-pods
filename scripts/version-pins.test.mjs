import { test } from 'node:test';
import assert from 'node:assert/strict';
import { updatePins } from './version-pins.mjs';

test('stable versions update install and checkout pins; prereleases leave them alone', () => {
  const input =
    'npm install container-pods@0.1.0\ngit clone --branch v0.1.0 https://github.com/mike-north-org/container-pods.git\n';
  assert.equal(updatePins(input, '0.2.0-rc.0'), input);
  assert.equal(
    updatePins(input, '0.2.0'),
    'npm install container-pods@0.2.0\ngit clone --branch v0.2.0 https://github.com/mike-north-org/container-pods.git\n',
  );
});
