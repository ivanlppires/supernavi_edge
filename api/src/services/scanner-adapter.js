/**
 * Scanner Adapter Service
 *
 * Periodically scans a mounted scanner directory (e.g., /scanner from E:\Slides\Completed)
 * for new SVS files. Discovers files recursively, deduplicates against scanner_files table,
 * registers new slides, and enqueues P0 jobs.
 *
 * Unlike the watcher (which moves files to raw/), the scanner adapter leaves files in place.
 * The raw_path stored in the DB points directly to the scanner mount location.
 *
 * Enable via env:
 *   SCANNER_ENABLED=true
 *   SCANNER_DIR=/scanner
 *   SCANNER_INTERVAL_MS=120000
 */

import { readdir, access } from 'fs/promises';
import { join, extname } from 'path';
import { constants } from 'fs';
import { hashFile } from '../lib/hash.js';
import { parseDsmeta, parseMoticPath, findDsmetaDir } from '../lib/dsmeta-parser.js';
import { createSlide, createJob, getSlide, updateSlide, updateSlideOcr, deduplicateSlideLabel, setSlideReviewStatus, countPendingReviewSlides, getRecentMaxCaseBase } from '../db/slides.js';
import { query } from '../db/index.js';
import { ocrLabelDetailed, isOcrEnabled } from '../lib/label-ocr.js';
import { isImplausiblyLowCaseNumber, parseCaseBase } from '../lib/case-plausibility.js';
import { pipelineLog } from './pipeline-log.js';
import { parsePathologyFilename } from '../lib/filename-parser.js';
import { scannerFileExists, insertScannerFile, getAllScannerFilePaths } from '../db/scanner.js';
import { enqueueJob } from '../lib/queue.js';
import { eventBus } from './events.js';

const WSI_EXTENSIONS = new Set(['.svs', '.ndpi', '.tif', '.tiff', '.mrxs']);

let scannerInterval = null;
let scanning = false;
let scannerState = {
  enabled: false,
  state: 'stopped',
  lastScan: null,
  lastScanCount: 0,
  totalDiscovered: 0,
  error: null,
};

export function getScannerState() {
  return { ...scannerState };
}

/**
 * Recursively find all SVS files under a directory.
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function findSvsFiles(dir) {
  const results = [];

  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.endsWith('.dsmeta')) continue;
        const subFiles = await findSvsFiles(fullPath);
        results.push(...subFiles);
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if (WSI_EXTENSIONS.has(ext)) {
          results.push(fullPath);
        }
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'EACCES') {
      console.error(`[Scanner] Error reading ${dir}: ${err.message}`);
    }
  }

  return results;
}

/**
 * Process a single newly discovered SVS file.
 */
async function processNewFile(filePath) {
  const filename = filePath.split('/').pop();
  const format = extname(filename).toLowerCase().replace('.', '');

  console.log(`[Scanner] Hashing ${filename}...`);
  const slideId = await hashFile(filePath);
  console.log(`[Scanner] ${filename} -> slideId: ${slideId.substring(0, 12)}...`);

  // Same content already registered (by the inbox watcher, or the same file
  // under another path): link this path and stop. Re-registering would reset
  // the slide to queued and run the whole pipeline (and the upload) again.
  const existing = await getSlide(slideId);
  if (existing && existing.status !== 'failed') {
    if (!existing.dsmeta_path) {
      const dsmetaPath = await findDsmetaDir(filePath);
      if (dsmetaPath) await updateSlideOcr(slideId, { dsmetaPath });
    }
    const pathInfo = parseMoticPath(filePath);
    await insertScannerFile({
      filePath,
      slideId,
      scannerBarcode: pathInfo?.barcode || existing.scanner_barcode || null,
      scannerGuid: pathInfo?.guid || null,
      scanDatetime: pathInfo?.scanDatetime || null,
    });
    console.log(`[Scanner] ${filename} is slide ${slideId.substring(0, 12)} already registered (${existing.status}); linked, not reprocessed`);
    return slideId;
  }

  let effectiveFilename = filename;
  let ocrStatus = null;
  // Motic writes `<file>.svs.dsmeta/` (label.jpg + slide2.jpg) next to the SVS.
  // Persist the path whenever it exists so the label photo is always available.
  const dsmetaPath = await findDsmetaDir(filePath);
  let externalFields = null;
  // slide_pipeline_events has a FK to slides — OCR runs before createSlide, so
  // buffer the observability entries and flush them once the row exists.
  const deferredLogs = [];

  const dsmetaDir = filePath + '.dsmeta';

  // 1. Try filename parser first — free, deterministic, no API call.
  const parsed = parsePathologyFilename(filename);
  if (parsed) {
    const fullName = `${parsed.caseBase}${parsed.label}`;
    const dedupName = await deduplicateSlideLabel(fullName, slideId);
    effectiveFilename = dedupName + '.' + format;
    externalFields = {
      externalCaseId: parsed.externalCaseId,
      externalCaseBase: parsed.externalCaseBase,
      externalSlideLabel: dedupName,
    };
    console.log(`[Scanner] Filename parsed: ${filename} -> ${effectiveFilename} (no OCR needed)`);
  }

  // 2. Fallback to OCR only when filename didn't match the pathology pattern.
  if (!externalFields && isOcrEnabled()) {
    try {
      await access(dsmetaDir, constants.R_OK);

      console.log(`[Scanner] OCR: found dsmeta at ${dsmetaDir}`);
      const ocr = await ocrLabelDetailed(dsmetaDir);
      let ocrResult = ocr.result;

      // Sanity check: a proposal far below the lab's recent case numbers is a
      // truncated/misread label (e.g. "26-2" → AP26000002). Drop it rather than
      // attach the slide to the wrong patient; the technician types the name.
      if (ocrResult) {
        const parsedBase = parseCaseBase(ocrResult.caseBase);
        const reference = parsedBase ? await getRecentMaxCaseBase(parsedBase.prefix, parsedBase.year) : null;
        if (reference && isImplausiblyLowCaseNumber(ocrResult.caseBase, reference)) {
          console.warn(`[Scanner] OCR: "${ocr.raw}" → ${ocrResult.fullName} is implausibly low vs recent ${reference}; treating as unreadable`);
          deferredLogs.push(['ingest', 'warn',
            `OCR proposal ${ocrResult.fullName} rejected: implausible vs recent cases (${reference}); slide left unnamed for review`,
            { raw: ocr.raw, finishReason: ocr.finishReason, reference }]);
          ocrResult = null;
        }
      }

      if (ocrResult) {
        const dedupName = await deduplicateSlideLabel(ocrResult.fullName, slideId);
        const newFilename = dedupName + '.' + format;
        console.log(`[Scanner] OCR: ${filename} -> ${newFilename}`);
        effectiveFilename = newFilename;
        ocrStatus = 'done';
        externalFields = {
          externalCaseId: `pathoweb:${ocrResult.caseBase}`,
          externalCaseBase: ocrResult.caseBase,
          externalSlideLabel: dedupName,
        };
        deferredLogs.push(['ingest', 'info', `OCR proposed ${dedupName} (awaiting review)`,
          { raw: ocr.raw, finishReason: ocr.finishReason }]);
      } else {
        console.log(`[Scanner] OCR: no usable name for ${filename} (${ocr.status}, raw="${ocr.raw ?? ''}", finishReason=${ocr.finishReason || 'n/a'}), processing with original name`);
        ocrStatus = 'pending';
        if (ocr.status !== 'no_image' && !deferredLogs.length) {
          deferredLogs.push(['ingest', 'warn', `OCR produced no name (${ocr.status})`,
            { raw: ocr.raw, finishReason: ocr.finishReason }]);
        }
      }
    } catch (err) {
      if (err.code === 'ENOENT') {
        console.log(`[Scanner] No label.jpg in .dsmeta for ${filename}`);
      } else {
        console.error(`[Scanner] OCR error for ${filename}: ${err.message}`);
        ocrStatus = 'pending';
      }
    }
  }

  // --- Register slide ---
  await createSlide({
    id: slideId,
    originalFilename: effectiveFilename,
    rawPath: filePath,
    format,
  });

  for (const [stage, level, message, details] of deferredLogs) {
    await pipelineLog(slideId, stage, level, message, details);
  }

  // Review state: a name typed by a person in the filename is trusted; an OCR
  // proposal (or no name at all) waits for a person in the review queue. The
  // slide is processed and uploaded either way — the cloud simply keeps
  // unconfirmed names out of PathoWeb until someone confirms.
  const reviewStatus = parsed ? 'confirmed' : 'pending';
  await setSlideReviewStatus(slideId, reviewStatus);
  if (reviewStatus === 'pending') {
    try {
      eventBus.emitPendingCountChanged(await countPendingReviewSlides());
    } catch (err) {
      console.warn(`[Scanner] Failed to broadcast pending count: ${err.message}`);
    }
  }

  const slideUpdates = { ...(externalFields || {}), ocrStatus, dsmetaPath };
  if (Object.values(slideUpdates).some(v => v !== null && v !== undefined)) {
    await updateSlideOcr(slideId, slideUpdates);
  }

  // --- Parse dsmeta for barcode/guid ---
  const pathInfo = parseMoticPath(filePath);
  let barcode = null;
  let guid = null;
  let scanDatetime = null;

  if (pathInfo) {
    barcode = pathInfo.barcode;
    guid = pathInfo.guid;
    scanDatetime = pathInfo.scanDatetime;
  }

  const dsmeta = await parseDsmeta(dsmetaDir);
  if (dsmeta) {
    barcode = dsmeta.barcode || barcode;
    guid = dsmeta.guid || guid;
  }

  if (barcode) {
    await updateSlide(slideId, { scannerBarcode: barcode });
  }

  await insertScannerFile({
    filePath,
    slideId,
    scannerBarcode: barcode,
    scannerGuid: guid,
    scanDatetime,
  });

  // --- Enqueue P0 processing ---
  const job = await createJob({ slideId, type: 'P0' });
  if (!job) {
    console.log(`[Scanner] P0 already active for ${slideId.substring(0, 12)}, skipping enqueue`);
    return slideId;
  }

  await enqueueJob({
    jobId: job.id,
    slideId,
    type: 'P0',
    rawPath: filePath,
    format,
  });

  eventBus.emitSlideImport(slideId, effectiveFilename, format);

  console.log(`[Scanner] Registered slide ${slideId.substring(0, 12)} (${effectiveFilename}, barcode=${barcode || 'unknown'}, ocr=${ocrStatus || 'n/a'})`);
  return slideId;
}

/**
 * Run one scan cycle: discover new files, process them.
 */
export async function runScan() {
  if (scanning) {
    console.log('[Scanner] Scan already in progress, skipping');
    return { scanned: 0, newFiles: 0 };
  }

  scanning = true;
  scannerState.state = 'scanning';

  const scannerDir = process.env.SCANNER_DIR || '/scanner';

  try {
    await access(scannerDir, constants.R_OK);

    const knownPaths = await getAllScannerFilePaths();

    const allFiles = await findSvsFiles(scannerDir);
    console.log(`[Scanner] Found ${allFiles.length} SVS files, ${knownPaths.size} already known`);

    const newFiles = allFiles.filter(f => !knownPaths.has(f));

    if (newFiles.length === 0) {
      scannerState.lastScan = new Date().toISOString();
      scannerState.lastScanCount = 0;
      scannerState.state = 'running';
      scanning = false;
      return { scanned: allFiles.length, newFiles: 0 };
    }

    console.log(`[Scanner] Processing ${newFiles.length} new files...`);

    let processed = 0;
    for (const filePath of newFiles) {
      try {
        await processNewFile(filePath);
        processed++;
      } catch (err) {
        console.error(`[Scanner] Failed to process ${filePath}: ${err.message}`);
      }
    }

    scannerState.lastScan = new Date().toISOString();
    scannerState.lastScanCount = processed;
    scannerState.totalDiscovered += processed;
    scannerState.state = 'running';
    scannerState.error = null;

    console.log(`[Scanner] Scan complete: ${processed}/${newFiles.length} new slides registered`);
    return { scanned: allFiles.length, newFiles: processed };
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'EACCES') {
      scannerState.state = 'dir_missing';
      scannerState.error = `Scanner directory not accessible: ${scannerDir}`;
      console.warn(`[Scanner] ${scannerState.error}`);
    } else {
      scannerState.state = 'running';
      scannerState.error = err.message;
      console.error(`[Scanner] Scan error: ${err.message}`);
    }
    return { scanned: 0, newFiles: 0 };
  } finally {
    scanning = false;
  }
}

/**
 * Start the scanner adapter.
 */
export async function startScanner() {
  const enabled = process.env.SCANNER_ENABLED === 'true';
  if (!enabled) {
    scannerState.enabled = false;
    scannerState.state = 'disabled';
    console.log('[Scanner] Scanner adapter disabled (SCANNER_ENABLED != true)');
    return;
  }

  const intervalMs = parseInt(process.env.SCANNER_INTERVAL_MS || '120000', 10);
  const scannerDir = process.env.SCANNER_DIR || '/scanner';

  scannerState.enabled = true;
  scannerState.state = 'running';

  console.log(`[Scanner] Starting scanner adapter`);
  console.log(`[Scanner]   directory: ${scannerDir}`);
  console.log(`[Scanner]   interval: ${intervalMs / 1000}s`);

  await runScan();

  scannerInterval = setInterval(() => {
    runScan().catch(err => {
      console.error(`[Scanner] Periodic scan error: ${err.message}`);
    });
  }, intervalMs);
}

/**
 * Stop the scanner adapter.
 */
export function stopScanner() {
  if (scannerInterval) {
    clearInterval(scannerInterval);
    scannerInterval = null;
  }
  scannerState.state = 'stopped';
}
