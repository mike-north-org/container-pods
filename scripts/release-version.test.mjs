import { test } from 'node:test';
import assert from 'node:assert/strict';
import { releaseVersion, verifyManifest } from './release-version.mjs';

test('accepts canonical tags only and matches GitHub prerelease status', () => {
  assert.deepEqual(releaseVersion('v0.1.0-rc.1', true), { version: '0.1.0-rc.1', distTag: 'next' });
  assert.deepEqual(releaseVersion('v0.1.0', false), { version: '0.1.0', distTag: 'latest' });
  for (const tag of ['v00.1.0', 'v0.01.0', 'v0.1.00'])
    assert.throws(() => releaseVersion(tag, false));
  for (const tag of ['v0.1.0-rc.01', 'v0.1.0-rc..1'])
    assert.throws(() => releaseVersion(tag, true));
  assert.throws(() => releaseVersion('v0.1.0', true));
  assert.throws(() => releaseVersion('v0.1.0-rc.1', false));
  assert.throws(() => verifyManifest('0.1.0-rc.1', '0.1.0-rc.01'));
});

test('requires the committed manifest version to match the release tag', () => {
  const { version } = releaseVersion('v0.1.0-rc.0', true);
  assert.doesNotThrow(() => verifyManifest('0.1.0-rc.0', version));
  assert.throws(() => verifyManifest('0.0.0', version), /Manifest version differs from tag/);
});
