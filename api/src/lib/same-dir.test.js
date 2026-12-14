import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { isSameDirectory } from './same-dir.js';

describe('isSameDirectory', () => {
  let root;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'samedir-'));
    await mkdir(join(root, 'a'));
    await mkdir(join(root, 'b'));
    await writeFile(join(root, 'f.txt'), 'x');
  });
  after(() => rm(root, { recursive: true, force: true }));

  it('is true for the same folder reached by two paths', async () => {
    assert.equal(await isSameDirectory(join(root, 'a'), join(root, 'b', '..', 'a')), true);
  });

  it('is true when stat reports the same dev and inode (two bind mounts)', async () => {
    const st = async () => ({ isDirectory: () => true, dev: 67, ino: 123n });
    assert.equal(await isSameDirectory('/data/inbox', '/scanner', st), true);
  });

  it('is false for different folders', async () => {
    assert.equal(await isSameDirectory(join(root, 'a'), join(root, 'b')), false);
  });

  it('is false for missing paths, files and empty input', async () => {
    assert.equal(await isSameDirectory(join(root, 'a'), join(root, 'nope')), false);
    assert.equal(await isSameDirectory(join(root, 'f.txt'), join(root, 'f.txt')), false);
    assert.equal(await isSameDirectory('', join(root, 'a')), false);
    assert.equal(await isSameDirectory(null, null), false);
  });
});
