import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { resolveBigtiffKey } from './bigtiff-key.js';

const ID = 'c452ac4d46dd6e4de120279158fa911365b25a74cd10d719cab6d8cb99f3f158';

describe('resolveBigtiffKey', () => {
  it('uses the key of a fresh upload', () => {
    const r = { status: 'READY', s3Prefix: `slides/${ID}/`, bigtiffKey: `slides/${ID}/slide.tif` };
    assert.equal(resolveBigtiffKey(r, null), `slides/${ID}/slide.tif`);
    assert.equal(resolveBigtiffKey(r, 'old/key.tif'), `slides/${ID}/slide.tif`);
  });

  it('keeps the recorded key when the cloud answers ALREADY_READY', () => {
    const r = { status: 'ALREADY_READY', s3Prefix: `slides/${ID}/` };
    assert.equal(resolveBigtiffKey(r, `slides/${ID}/slide.tif`), `slides/${ID}/slide.tif`);
  });

  it('falls back to the canonical key from the prefix when none was recorded', () => {
    const r = { status: 'ALREADY_READY', s3Prefix: `slides/${ID}/` };
    assert.equal(resolveBigtiffKey(r, null), `slides/${ID}/slide.tif`);
  });

  it('is null when nothing says where the file is', () => {
    assert.equal(resolveBigtiffKey({ status: 'ALREADY_READY' }, null), null);
    assert.equal(resolveBigtiffKey(null, undefined), null);
  });
});
