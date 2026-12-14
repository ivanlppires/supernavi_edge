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
 * Until 0.6.1 the installer also mounted the scanner folder as the watcher
 * inbox, so most scanner slides were copied into RAW_DIR and their raw_path
 * points to that copy. Such a copy is the slide's original just the same and
 * is removed under the same rules.
 *
 * A file is removed only when ALL hold:
 *   - the slide came from the scanner (scanner_files row) and its raw_path is
 *     either that scanner file inside SCANNER_DIR or the copy inside RAW_DIR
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
const DEFAULT_RAW_DIR = process.env.RAW_DIR || '/data/raw';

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
export function buildCandidatesQuery(retentionDays, limit = BATCH_LIMIT, rawDir = DEFAULT_RAW_DIR) {
  // Container path (POSIX); isInsideDir re-checks every row before deleting
  const rawPrefix = rawDir.replace(/\/+$/, '') + '/';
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
                          WHERE sf.slide_id = s.id
                            AND (sf.file_path = s.raw_path OR starts_with(s.raw_path, $3)))
             AND NOT EXISTS (SELECT 1 FROM jobs j
                              WHERE j.slide_id = s.id AND j.status IN ('queued', 'running'))
           ORDER BY s.cloud_upload_at
           LIMIT $2`,
    params: [retentionDays, limit, rawPrefix],
  };
}

/**
 * Why a folder must not be cleaned now (missing, unreadable or empty — an
 * unplugged drive or unshared volume would make every file look deleted).
 * @returns {Promise<string|null>} null when the folder is usable
 */
async function folderProblem(dir, label, readdir) {
  try {
    const entries = await readdir(dir);
    if (entries.length === 0) return `${label} vazia ou não montada (${dir}); limpeza adiada.`;
    return null;
  } catch (err) {
    return `${label} inacessível (${dir}: ${err.code || err.message}); limpeza adiada.`;
  }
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
  rawDir = DEFAULT_RAW_DIR,
  retentionDays = CLEANUP_DEFAULTS.retentionDays,
} = {}) {
  const result = { candidates: 0, deleted: 0, alreadyGone: 0, freedBytes: 0, failed: 0, skipped: 0, error: null };

  // A missing or empty mount (drive unplugged, volume not shared) would make
  // every file look "already deleted". Only clean a folder that is there.
  const locations = [
    { dir: scannerDir, problem: await folderProblem(scannerDir, 'Pasta do scanner', readdir),
      where: 'da pasta do scanner' },
    { dir: rawDir, problem: await folderProblem(rawDir, 'Pasta de originais (raw)', readdir),
      where: 'da cópia local (raw)' },
  ];
  const problems = locations.filter(l => l.problem).map(l => l.problem);
  if (problems.length === locations.length) {
    result.error = problems.join(' ');
    return result;
  }
  // An unavailable scanner folder is always worth showing; an empty raw folder
  // is normal (new installs), so it only counts when a slide needs it.
  const reported = new Set(locations[0].problem ? [locations[0].problem] : []);

  const { sql, params } = buildCandidatesQuery(retentionDays, BATCH_LIMIT, rawDir);
  const { rows } = await query(sql, params);
  result.candidates = rows.length;

  for (const row of rows) {
    const loc = locations.find(l => isInsideDir(row.raw_path, l.dir));
    if (!loc) {
      result.skipped++;
      continue;
    }
    if (loc.problem) {
      result.skipped++;
      reported.add(loc.problem);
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
          // The whole folder is read-only: stop trying it, go on with the other one
          loc.problem = `A pasta ${loc.dir} não permite apagar arquivos (${err.code}). Verifique se ela está montada sem :ro.`;
          console.error(`[Cleanup] ${loc.problem}`);
          reported.add(loc.problem);
          result.skipped++;
          continue;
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
      await log(row.id, 'cleanup', 'info', `Original já não estava ${loc.where}`, { rawPath: row.raw_path });
    } else {
      result.deleted++;
      result.freedBytes += size;
      await log(row.id, 'cleanup', 'info',
        `Original removido ${loc.where} (lâmina na nuvem há mais de ${retentionDays} dias)`,
        { rawPath: row.raw_path, bytes: size });
    }
  }

  if (reported.size) result.error = [...reported].join(' ');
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
