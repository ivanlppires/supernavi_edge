/**
 * Scanner-folder cleanup
 *
 * The scanner adapter reads each SVS in place (raw_path points into the
 * scanner folder) only to build the BigTIFF and upload it to Wasabi. After
 * that the original is never read again for viewing: the viewer and PathoWeb
 * open the BigTIFF from the cloud. Left alone, the originals fill the lab's
 * disk (2026-12-14: the pathologist was deleting them by hand).
 *
 * This service removes the original SVS from the scanner folder once the
 * slide has been safely in the cloud for `retentionDays`. It never touches
 * the slide record, the derived files, the `.dsmeta` folder (label and slide
 * photos, a few KB) or anything in Wasabi.
 *
 * A file is removed only when ALL hold:
 *   - it was discovered by the scanner adapter (scanner_files row with the
 *     same path) and lies inside SCANNER_DIR
 *   - the slide is ready, BigTIFF pipeline, tilegen done, upload done, and
 *     has an s3_bigtiff_key
 *   - the upload finished more than retentionDays ago
 *   - no job for the slide is queued or running
 *
 * A file already gone (deleted by hand) is just recorded as deleted.
 * Re-processing a cleaned slide is no longer possible (the original is gone);
 * the reprocess route says so.
 */

import { stat as fsStat, unlink as fsUnlink, readdir as fsReaddir } from 'fs/promises';
import { resolve, sep } from 'path';
import { query as dbQuery } from '../db/index.js';
import { pipelineLog } from './pipeline-log.js';
import { getConfig } from '../lib/edge-config.js';

export const CLEANUP_DEFAULTS = Object.freeze({ enabled: true, retentionDays: 7 });

const FIRST_RUN_DELAY_MS = 5 * 60 * 1000;
const INTERVAL_MS = parseInt(process.env.SCANNER_CLEANUP_INTERVAL_MS || String(60 * 60 * 1000), 10);
const BATCH_LIMIT = 500;

// Errors that mean "this folder cannot be written" — stop the run, don't retry each file.
const READ_ONLY_CODES = new Set(['EROFS', 'EACCES', 'EPERM']);

let timer = null;
let firstRunTimer = null;
let running = false;
const state = {
  enabled: false,
  retentionDays: CLEANUP_DEFAULTS.retentionDays,
  lastRun: null,
  lastDeleted: 0,
  lastFreedBytes: 0,
  totalDeleted: 0,
  totalFreedBytes: 0,
  error: null,
};

export function getCleanupState() {
  return { ...state };
}

/**
 * Effective cleanup settings from edge-config (falls back to defaults).
 * @param {object} [config]
 * @returns {{ enabled: boolean, retentionDays: number }}
 */
export function getCleanupSettings(config = getConfig()) {
  const c = config?.scannerCleanup || {};
  return {
    enabled: typeof c.enabled === 'boolean' ? c.enabled : CLEANUP_DEFAULTS.enabled,
    retentionDays: Number.isInteger(c.retentionDays) ? c.retentionDays : CLEANUP_DEFAULTS.retentionDays,
  };
}

/**
 * True when filePath is strictly inside dir (not dir itself, no `..` escape).
 */
export function isInsideDir(filePath, dir) {
  if (!filePath || !dir) return false;
  const root = resolve(dir);
  const target = resolve(filePath);
  return target !== root && target.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * SQL selecting slides whose original can be removed from the scanner folder.
 */
export function buildCandidatesQuery(retentionDays, limit = BATCH_LIMIT) {
  return {
    sql: `SELECT s.id, s.raw_path, s.original_filename, s.cloud_upload_at
            FROM slides s
           WHERE s.raw_deleted_at IS NULL
             AND s.raw_path IS NOT NULL
             AND s.status = 'ready'
             AND s.pipeline_mode = 'bigtiff_iiif'
             AND s.tilegen_status = 'done'
             AND s.cloud_upload_status = 'done'
             AND s.s3_bigtiff_key IS NOT NULL
             AND s.cloud_upload_at IS NOT NULL
             AND s.cloud_upload_at < NOW() - make_interval(days => $1::int)
             AND EXISTS (SELECT 1 FROM scanner_files sf
                          WHERE sf.slide_id = s.id AND sf.file_path = s.raw_path)
             AND NOT EXISTS (SELECT 1 FROM jobs j
                              WHERE j.slide_id = s.id AND j.status IN ('queued', 'running'))
           ORDER BY s.cloud_upload_at
           LIMIT $2`,
    params: [retentionDays, limit],
  };
}

/**
 * One cleanup pass. Dependencies are injectable for tests.
 *
 * @returns {Promise<{ candidates: number, deleted: number, alreadyGone: number,
 *   freedBytes: number, failed: number, skipped: number, error: string|null }>}
 */
export async function runCleanupOnce({
  query = dbQuery,
  stat = fsStat,
  unlink = fsUnlink,
  readdir = fsReaddir,
  log = pipelineLog,
  scannerDir = process.env.SCANNER_DIR || '/scanner',
  retentionDays = CLEANUP_DEFAULTS.retentionDays,
} = {}) {
  const result = { candidates: 0, deleted: 0, alreadyGone: 0, freedBytes: 0, failed: 0, skipped: 0, error: null };

  // A missing or empty mount (drive unplugged, volume not shared) would make
  // every file look "already deleted". Do nothing unless the folder is there.
  try {
    const entries = await readdir(scannerDir);
    if (entries.length === 0) {
      result.error = `Pasta do scanner vazia ou não montada (${scannerDir}); limpeza adiada.`;
      return result;
    }
  } catch (err) {
    result.error = `Pasta do scanner inacessível (${scannerDir}: ${err.code || err.message}); limpeza adiada.`;
    return result;
  }

  const { sql, params } = buildCandidatesQuery(retentionDays);
  const { rows } = await query(sql, params);
  result.candidates = rows.length;

  for (const row of rows) {
    if (!isInsideDir(row.raw_path, scannerDir)) {
      result.skipped++;
      continue;
    }

    let size = 0;
    let gone = false;
    try {
      const st = await stat(row.raw_path);
      if (!st.isFile()) {
        result.skipped++;
        continue;
      }
      size = st.size;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        result.failed++;
        console.warn(`[Cleanup] stat ${row.raw_path}: ${err.message}`);
        continue;
      }
      gone = true;
    }

    if (!gone) {
      try {
        await unlink(row.raw_path);
      } catch (err) {
        if (err.code === 'ENOENT') {
          gone = true;
        } else if (READ_ONLY_CODES.has(err.code)) {
          result.error = `A pasta do scanner não permite apagar arquivos (${err.code}). Verifique se ela está montada sem :ro.`;
          console.error(`[Cleanup] ${result.error}`);
          break;
        } else {
          result.failed++;
          console.warn(`[Cleanup] unlink ${row.raw_path}: ${err.message}`);
          continue;
        }
      }
    }

    await query('UPDATE slides SET raw_deleted_at = NOW() WHERE id = $1', [row.id]);
    if (gone) {
      result.alreadyGone++;
      await log(row.id, 'cleanup', 'info', 'Original já não estava na pasta do scanner', { rawPath: row.raw_path });
    } else {
      result.deleted++;
      result.freedBytes += size;
      await log(row.id, 'cleanup', 'info',
        `Original removido da pasta do scanner (lâmina na nuvem há mais de ${retentionDays} dias)`,
        { rawPath: row.raw_path, bytes: size });
    }
  }

  return result;
}

async function tick() {
  if (running) return;
  const settings = getCleanupSettings();
  state.enabled = settings.enabled;
  state.retentionDays = settings.retentionDays;
  if (!settings.enabled) return;

  running = true;
  try {
    const r = await runCleanupOnce({ retentionDays: settings.retentionDays });
    state.lastRun = new Date().toISOString();
    state.lastDeleted = r.deleted;
    state.lastFreedBytes = r.freedBytes;
    state.totalDeleted += r.deleted;
    state.totalFreedBytes += r.freedBytes;
    state.error = r.error;
    if (r.deleted || r.alreadyGone || r.failed || r.error) {
      console.log(`[Cleanup] ${r.deleted} originals removed (${(r.freedBytes / 1024 ** 3).toFixed(2)} GB), ` +
        `${r.alreadyGone} already gone, ${r.failed} failed, ${r.skipped} skipped`);
    }
  } catch (err) {
    state.lastRun = new Date().toISOString();
    state.error = err.message;
    console.error(`[Cleanup] run failed: ${err.message}`);
  } finally {
    running = false;
  }
}

/**
 * Start the periodic cleanup. Only meaningful when the scanner adapter is on.
 */
export function startScannerCleanup() {
  if (process.env.SCANNER_ENABLED !== 'true') {
    console.log('[Cleanup] Scanner disabled, scanner-folder cleanup not started');
    return;
  }
  const settings = getCleanupSettings();
  state.enabled = settings.enabled;
  state.retentionDays = settings.retentionDays;
  console.log(`[Cleanup] Scanner-folder cleanup: enabled=${settings.enabled}, retention=${settings.retentionDays} days, every ${INTERVAL_MS / 60000} min`);

  firstRunTimer = setTimeout(() => { tick(); }, FIRST_RUN_DELAY_MS);
  timer = setInterval(() => { tick(); }, INTERVAL_MS);
}

export function stopScannerCleanup() {
  if (firstRunTimer) clearTimeout(firstRunTimer);
  if (timer) clearInterval(timer);
  firstRunTimer = null;
  timer = null;
}
