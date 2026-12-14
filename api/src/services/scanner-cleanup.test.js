import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, access } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  isInsideDir,
  buildCandidatesQuery,
  runCleanupOnce,
  getCleanupSettings,
  CLEANUP_DEFAULTS,
} from './scanner-cleanup.js';

const exists = (p) => access(p).then(() => true, () => false);

/** Fake db: first query returns candidate rows, later calls are recorded. */
function fakeDb(rows) {
  const calls = [];
  return {
    calls,
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (calls.length === 1) return { rows };
      return { rows: [] };
    },
  };
}

function fakeLog() {
  const entries = [];
  return { entries, log: async (...args) => { entries.push(args); } };
}

describe('isInsideDir', () => {
  it('accepts files strictly inside the folder', () => {
    assert.equal(isInsideDir('/scanner/2026/a.svs', '/scanner'), true);
    assert.equal(isInsideDir('/scanner/a.svs', '/scanner/'), true);
  });

  it('rejects the folder itself, siblings and escapes', () => {
    assert.equal(isInsideDir('/scanner', '/scanner'), false);
    assert.equal(isInsideDir('/scanner2/a.svs', '/scanner'), false);
    assert.equal(isInsideDir('/scanner/../data/raw/a.svs', '/scanner'), false);
    assert.equal(isInsideDir('/data/raw/a.svs', '/scanner'), false);
    assert.equal(isInsideDir(null, '/scanner'), false);
  });
});

describe('buildCandidatesQuery', () => {
  it('only selects slides safely in the cloud and found by the scanner', () => {
    const { sql, params } = buildCandidatesQuery(7, 50);
    for (const clause of [
      'raw_deleted_at IS NULL',
      "pipeline_mode = 'bigtiff_iiif'",
      "cloud_upload_status = 'done'",
      "tilegen_status = 'done'",
      's3_bigtiff_key IS NOT NULL',
      'scanner_files',
      "j.status IN ('queued', 'running')",
    ]) {
      assert.ok(sql.includes(clause), `missing: ${clause}`);
    }
    assert.deepEqual(params, [7, 50, '/data/raw/']);
  });

  it('accepts the scanner file itself or the copy in the raw folder', () => {
    const { sql, params } = buildCandidatesQuery(7, 50, '/data/raw/');
    assert.match(sql, /sf\.file_path = s\.raw_path OR starts_with\(s\.raw_path, \$3\)/);
    assert.equal(params[2], '/data/raw/');
  });
});

describe('getCleanupSettings', () => {
  it('falls back to defaults', () => {
    assert.deepEqual(getCleanupSettings({}), { ...CLEANUP_DEFAULTS });
  });

  it('reads the config values', () => {
    assert.deepEqual(
      getCleanupSettings({ scannerCleanup: { enabled: false, retentionDays: 30 } }),
      { enabled: false, retentionDays: 30 },
    );
  });
});

describe('runCleanupOnce (real filesystem)', () => {
  let scannerDir;
  let outsideDir;
  let rawDir;
  let emptyRaw;

  before(async () => {
    scannerDir = await mkdtemp(join(tmpdir(), 'cleanup-scanner-'));
    outsideDir = await mkdtemp(join(tmpdir(), 'cleanup-outside-'));
    rawDir = await mkdtemp(join(tmpdir(), 'cleanup-raw-'));
    emptyRaw = await mkdtemp(join(tmpdir(), 'cleanup-emptyraw-'));
    await writeFile(join(rawDir, '.keep'), '');
  });

  after(async () => {
    for (const d of [scannerDir, outsideDir, rawDir, emptyRaw]) {
      await rm(d, { recursive: true, force: true });
    }
  });

  it('removes the copy in the raw folder, recording where it was', async () => {
    const copy = join(rawDir, 'abc_slide.svs');
    await writeFile(copy, Buffer.alloc(500));
    await writeFile(join(scannerDir, 'present.txt'), '');
    const db = fakeDb([{ id: 'abc', raw_path: copy }]);
    const { entries, log } = fakeLog();
    const r = await runCleanupOnce({ query: db.query, log, scannerDir, rawDir, retentionDays: 7 });

    assert.equal(r.deleted, 1);
    assert.equal(r.freedBytes, 500);
    assert.equal(r.error, null);
    assert.equal(await exists(copy), false);
    assert.deepEqual(db.calls[1].params, ['abc']);
    assert.match(entries[0][3], /cópia local \(raw\)/);
  });

  it('still cleans the raw folder when the scanner folder is unavailable, and says so', async () => {
    const copy = join(rawDir, 'def_slide.svs');
    await writeFile(copy, 'x');
    const db = fakeDb([{ id: 'def', raw_path: copy }]);
    const r = await runCleanupOnce({ query: db.query, log: async () => {}, scannerDir: join(outsideDir, 'nope'), rawDir });

    assert.equal(r.deleted, 1);
    assert.match(r.error, /Pasta do scanner inacessível/);
  });

  it('skips raw copies, marking nothing, when the raw folder looks unmounted', async () => {
    const db = fakeDb([{ id: 'ghost', raw_path: join(emptyRaw, 'ghost.svs') }]);
    const r = await runCleanupOnce({ query: db.query, log: async () => {}, scannerDir, rawDir: emptyRaw });

    assert.equal(r.skipped, 1);
    assert.equal(r.alreadyGone, 0);
    assert.match(r.error, /raw\) vazia ou não montada/);
    assert.equal(db.calls.length, 1, 'no UPDATE: an empty mount is not a deleted file');
  });

  it('removes the SVS, keeps .dsmeta, records the deletion', async () => {
    const dir = join(scannerDir, '2026', 'slide1');
    await mkdir(join(dir, 'a.svs.dsmeta'), { recursive: true });
    const svs = join(dir, 'a.svs');
    await writeFile(svs, Buffer.alloc(1234));
    await writeFile(join(dir, 'a.svs.dsmeta', 'label.jpg'), 'label');

    const db = fakeDb([{ id: 'slide1', raw_path: svs }]);
    const { entries, log } = fakeLog();
    const r = await runCleanupOnce({ query: db.query, log, scannerDir, retentionDays: 7 });

    assert.equal(r.deleted, 1);
    assert.equal(r.freedBytes, 1234);
    assert.equal(await exists(svs), false);
    assert.equal(await exists(join(dir, 'a.svs.dsmeta', 'label.jpg')), true);
    assert.match(db.calls[1].sql, /raw_deleted_at = NOW\(\)/);
    assert.deepEqual(db.calls[1].params, ['slide1']);
    assert.equal(entries[0][1], 'cleanup');
  });

  it('records a file already deleted by hand without counting freed bytes', async () => {
    const db = fakeDb([{ id: 'gone', raw_path: join(scannerDir, 'gone.svs') }]);
    const { log } = fakeLog();
    const r = await runCleanupOnce({ query: db.query, log, scannerDir });

    assert.equal(r.alreadyGone, 1);
    assert.equal(r.deleted, 0);
    assert.equal(r.freedBytes, 0);
    assert.deepEqual(db.calls[1].params, ['gone']);
  });

  it('never touches a file outside the scanner folder', async () => {
    const svs = join(outsideDir, 'b.svs');
    await writeFile(svs, 'x');
    const db = fakeDb([{ id: 'out', raw_path: svs }]);
    const r = await runCleanupOnce({ query: db.query, log: async () => {}, scannerDir });

    assert.equal(r.skipped, 1);
    assert.equal(await exists(svs), true);
    assert.equal(db.calls.length, 1, 'no UPDATE for a skipped slide');
  });

  it('does nothing when the scanner folder is empty or missing', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'cleanup-empty-'));
    try {
      const db = fakeDb([{ id: 'x', raw_path: join(empty, 'x.svs') }]);
      const r1 = await runCleanupOnce({ query: db.query, log: async () => {}, scannerDir: empty });
      assert.match(r1.error, /vazia ou não montada/);
      assert.equal(db.calls.length, 0);

      const r2 = await runCleanupOnce({ query: db.query, log: async () => {}, scannerDir: join(empty, 'nope') });
      assert.match(r2.error, /inacessível/);
      assert.equal(db.calls.length, 0);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it('stops at the first read-only error and marks nothing', async () => {
    const one = join(scannerDir, 'ro1.svs');
    const two = join(scannerDir, 'ro2.svs');
    await writeFile(one, 'x');
    await writeFile(two, 'x');
    const db = fakeDb([{ id: 'ro1', raw_path: one }, { id: 'ro2', raw_path: two }]);
    let unlinkCalls = 0;
    const unlink = async () => {
      unlinkCalls++;
      const err = new Error('read-only file system');
      err.code = 'EROFS';
      throw err;
    };
    const r = await runCleanupOnce({ query: db.query, unlink, log: async () => {}, scannerDir });

    assert.match(r.error, /EROFS/);
    assert.equal(unlinkCalls, 1);
    assert.equal(db.calls.length, 1, 'no UPDATE when nothing was deleted');
    assert.equal(await exists(one), true);
  });

  it('skips a slide whose file fails to delete for another reason and goes on', async () => {
    const bad = join(scannerDir, 'bad.svs');
    const good = join(scannerDir, 'good.svs');
    await writeFile(bad, 'x');
    await writeFile(good, 'yy');
    const db = fakeDb([{ id: 'bad', raw_path: bad }, { id: 'good', raw_path: good }]);
    const { unlink: realUnlink } = await import('fs/promises');
    const unlink = async (p) => {
      if (p === bad) { const e = new Error('busy'); e.code = 'EBUSY'; throw e; }
      return realUnlink(p);
    };
    const r = await runCleanupOnce({ query: db.query, unlink, log: async () => {}, scannerDir });

    assert.equal(r.failed, 1);
    assert.equal(r.deleted, 1);
    assert.equal(await exists(bad), true);
    assert.equal(await exists(good), false);
    assert.deepEqual(db.calls.slice(1).map(c => c.params[0]), ['good']);
  });
});
