import { it } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'os';
import { diskUsage } from './disk-usage.js';

it('reports free and total bytes of a real folder', async () => {
  const d = await diskUsage(tmpdir());
  assert.ok(d.totalBytes > 0);
  assert.ok(d.freeBytes >= 0 && d.freeBytes <= d.totalBytes);
  assert.ok(d.freePercent >= 0 && d.freePercent <= 100);
});

it('computes from statfs blocks', async () => {
  const d = await diskUsage('/x', async () => ({ blocks: 1000, bavail: 250, bsize: 4096 }));
  assert.deepEqual(d, { freeBytes: 250 * 4096, totalBytes: 1000 * 4096, freePercent: 25 });
});

it('returns null for a missing folder', async () => {
  assert.equal(await diskUsage('/definitely/not/here'), null);
});
