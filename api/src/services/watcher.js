import { watch, createReadStream, createWriteStream } from 'fs';
import { readdir, mkdir, stat, unlink, access, rename } from 'fs/promises';
import { join, basename, extname } from 'path';
import { constants } from 'fs';
import { randomUUID } from 'crypto';
import { pipeline } from 'stream/promises';
import { hashFile } from '../lib/hash.js';
import { enqueueJob } from '../lib/queue.js';
import { createSlide, createJob, updateSlide, getSlide, setSlideReviewStatus, countPendingReviewSlides } from '../db/slides.js';
import { eventBus } from './events.js';
import { parsePathologyFilename } from '../lib/filename-parser.js';
import { loadConfig, getConfig } from '../lib/edge-config.js';
import { pipelineLog } from './pipeline-log.js';
import { slideHasScannerFile } from '../db/scanner.js';
import { isSameDirectory } from '../lib/same-dir.js';

// Supported formats by category
const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png'];
const WSI_EXTENSIONS = ['.svs', '.tif', '.tiff', '.ndpi', '.mrxs'];
const SUPPORTED_EXTENSIONS = [...IMAGE_EXTENSIONS, ...WSI_EXTENSIONS];

// ============================================================================
// Watcher state
// ============================================================================

// 'running' | 'needs_config' | 'dir_inaccessible' | 'scanner_dir' | 'stopped'
// scanner_dir: the inbox is the scanner folder, which the scanner adapter reads
// in place — the watcher stays off so slides are not copied into raw/ twice.
let watcherState = 'stopped';
let watcherError = null;
let watcherIngestDir = null;
let dirHealthInterval = null;
let fsWatcher = null;

/**
 * Get current watcher state.
 * @returns {{ state: string, error: string|null, ingestDir: string|null }}
 */
export function getWatcherState() {
  return { state: watcherState, error: watcherError, ingestDir: watcherIngestDir };
}

/**
 * Stop the watcher and health check interval.
 */
export function stopWatcher() {
  if (fsWatcher) {
    fsWatcher.close();
    fsWatcher = null;
  }
  if (dirHealthInterval) {
    clearInterval(dirHealthInterval);
    dirHealthInterval = null;
  }
  watcherState = 'stopped';
}

// ============================================================================
// Helpers
// ============================================================================

// Determine format category from extension
function getFormat(ext) {
  const lower = ext.toLowerCase();
  if (['.jpg', '.jpeg'].includes(lower)) return 'jpg';
  if (lower === '.png') return 'png';
  if (lower === '.svs') return 'svs';
  if (['.tif', '.tiff'].includes(lower)) return 'tiff';
  if (lower === '.ndpi') return 'ndpi';
  if (lower === '.mrxs') return 'mrxs';
  return 'unknown';
}

async function ensureDirectories(ingestDir, rawDir, derivedDir) {
  await mkdir(ingestDir, { recursive: true });
  await mkdir(rawDir, { recursive: true });
  await mkdir(derivedDir, { recursive: true });
}

/**
 * Copy file to RAW_DIR with size verification and atomic rename.
 * Returns the final rawPath. Does NOT delete the source.
 */
async function commitToRaw(src, destDir, finalName, srcSize) {
  const tempName = `.ingest-${randomUUID()}.tmp`;
  const tempPath = join(destDir, tempName);
  const finalPath = join(destDir, finalName);

  console.log(`[ingest] copy start: ${basename(src)} -> ${tempName} (${(srcSize / 1024 / 1024).toFixed(1)} MB)`);

  await pipeline(
    createReadStream(src),
    createWriteStream(tempPath)
  );

  // Verify copy size matches source
  const destStats = await stat(tempPath);
  if (destStats.size !== srcSize) {
    await unlink(tempPath).catch(() => {});
    throw new Error(
      `Size mismatch after copy: src=${srcSize} dest=${destStats.size} file=${basename(src)}`
    );
  }
  console.log(`[ingest] copy done, size verify ok: ${destStats.size} bytes`);

  // Atomic rename temp -> final
  await rename(tempPath, finalPath);
  console.log(`[ingest] raw committed: ${finalPath}`);

  return finalPath;
}

// ============================================================================
// File processing
// ============================================================================

async function processFile(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    return;
  }

  const originalName = basename(filePath);
  const format = getFormat(ext);
  const config = getConfig();
  const stableMs = (config.stableSeconds || 15) * 1000;
  const RAW_DIR = process.env.RAW_DIR || config.rawDirContainer || '/data/raw';

  // Wait for file to be fully written
  const isWSI = WSI_EXTENSIONS.includes(ext);
  const initialWait = isWSI ? stableMs * 0.5 : stableMs * 0.25;
  await new Promise(r => setTimeout(r, initialWait));

  try {
    // Verify file still exists and is accessible
    const fileStats = await stat(filePath);

    // For large files, wait full stableSeconds and check size stability
    if (isWSI && fileStats.size > 100 * 1024 * 1024) {
      await new Promise(r => setTimeout(r, stableMs));
      const newStats = await stat(filePath);
      if (newStats.size !== fileStats.size) {
        console.log(`File ${originalName} still being written, will retry...`);
        setTimeout(() => processFile(filePath), stableMs);
        return;
      }
    }

    const srcSize = fileStats.size;
    if (srcSize === 0) {
      console.warn(`[ingest] Skipping empty file: ${originalName}`);
      return;
    }

    // Calculate slideId from file contents
    console.log(`[ingest] Hashing ${originalName} (${(srcSize / 1024 / 1024).toFixed(1)} MB)...`);
    const slideId = await hashFile(filePath);
    console.log(`[ingest] ${originalName} -> slideId: ${slideId.substring(0, 12)}... (format: ${format})`);

    // The scanner adapter already owns this slide and reads it in place; a copy
    // in raw/ would double the disk use and re-run the whole pipeline.
    if (await slideHasScannerFile(slideId)) {
      console.log(`[ingest] ${originalName} already registered by the scanner adapter, skipping copy`);
      return;
    }

    // ── Step 1: commit raw file (copy + verify + atomic rename) ──
    const rawFileName = `${slideId}_${originalName}`;
    const rawPath = join(RAW_DIR, rawFileName);

    // Skip if raw file already exists with correct size (re-scan)
    try {
      const existingRaw = await stat(rawPath);
      if (existingRaw.size === srcSize) {
        console.log(`[ingest] Raw already exists with correct size, skipping: ${rawFileName}`);
        return;
      }
      // Exists but wrong size - overwrite
      console.warn(`[ingest] Raw exists but size mismatch (${existingRaw.size} vs ${srcSize}), re-copying: ${rawFileName}`);
    } catch {
      // File doesn't exist - proceed with copy
    }

    await commitToRaw(filePath, RAW_DIR, rawFileName, srcSize);

    // Double-check: raw file must exist and have correct size before proceeding
    const rawStats = await stat(rawPath);
    if (rawStats.size !== srcSize) {
      throw new Error(`[ingest] Raw file verification failed after commit: expected=${srcSize} actual=${rawStats.size}`);
    }

    // The copy takes minutes; the scanner adapter may have registered the
    // slide meanwhile. Drop our copy instead of overwriting its raw_path.
    if (await slideHasScannerFile(slideId)) {
      await unlink(rawPath).catch(() => {});
      console.log(`[ingest] ${originalName} registered by the scanner adapter during the copy, discarded raw copy`);
      return;
    }

    // ── Step 2: create DB record ──
    const existedBefore = Boolean(await getSlide(slideId));
    const slide = await createSlide({
      id: slideId,
      originalFilename: originalName,
      rawPath: rawPath,
      format: format
    });

    // Parse filename for PathoWeb external case linkage
    const parsed = parsePathologyFilename(originalName);

    // Review state for new slides: a name typed by a person in the filename is
    // trusted; anything else waits in the review queue (the slide still
    // processes and uploads; the cloud keeps it out of PathoWeb until confirmed).
    if (!existedBefore) {
      await setSlideReviewStatus(slideId, parsed ? 'confirmed' : 'pending');
      if (!parsed) {
        try {
          eventBus.emitPendingCountChanged(await countPendingReviewSlides());
        } catch (err) {
          console.warn(`[ingest] Failed to broadcast pending count: ${err.message}`);
        }
      }
    }
    if (parsed) {
      await updateSlide(slideId, {
        externalCaseId: parsed.externalCaseId,
        externalCaseBase: parsed.externalCaseBase,
        externalSlideLabel: parsed.label,
      });
      console.log(`[ingest] PathoWeb case detected: ${parsed.caseBase} label=${parsed.label}`);
    }

    // ── Step 3: enqueue P0 (only after raw is confirmed) ──
    const job = await createJob({
      slideId: slideId,
      type: 'P0'
    });

    if (!job) {
      console.log(`[ingest] P0 already active for ${slideId.substring(0, 12)}, skipping`);
      return;
    }

    await enqueueJob({
      jobId: job.id,
      slideId: slideId,
      type: 'P0',
      rawPath: rawPath,
      format: format
    });

    console.log(`[ingest] P0 enqueued for ${slideId.substring(0, 12)}... (${originalName}) [${format}]`);
    await pipelineLog(slideId, 'ingest', 'info', 'Slide ingested and P0 enqueued', {
      filename: originalName, format, sizeBytes: srcSize
    });

    // Emit SSE event for slide import
    eventBus.emitSlideImport(slideId, originalName, format);
  } catch (err) {
    // Ingest failed: original stays in inbox, no jobs enqueued.
    // Log to pipeline_events keyed by filename — we don't have a slideId yet
    // because hashing/createSlide may have failed.
    console.error(`[ingest] FAILED for ${originalName}: ${err.message}`);
    eventBus.emit('sse', {
      event: 'ingest:failed',
      data: { filename: originalName, error: err.message, timestamp: Date.now() }
    });
  }
}

async function scanExisting(ingestDir) {
  try {
    const config = getConfig();
    const RAW_DIR = process.env.RAW_DIR || config.rawDirContainer || '/data/raw';

    // Build set of original filenames already in /data/raw
    // Raw files are named: {slideId}_{originalFilename}
    let knownFiles = new Set();
    try {
      const rawFiles = await readdir(RAW_DIR);
      for (const rf of rawFiles) {
        // Extract original filename after the first underscore past the 64-char hash
        const underscoreIdx = rf.indexOf('_', 60);
        if (underscoreIdx > 0) {
          const origName = rf.substring(underscoreIdx + 1);
          knownFiles.add(origName);
        }
      }
    } catch {
      // RAW_DIR not readable — skip optimization, hash everything
    }

    const files = await readdir(ingestDir);
    let skipped = 0;
    let processed = 0;

    for (const file of files) {
      const ext = extname(file).toLowerCase();
      if (!SUPPORTED_EXTENSIONS.includes(ext)) continue;

      // Fast path: skip if already processed (exists in /data/raw)
      if (knownFiles.has(file)) {
        skipped++;
        continue;
      }

      const filePath = join(ingestDir, file);
      await processFile(filePath);
      processed++;
    }

    console.log(`[ingest] Scan complete: ${skipped} already processed, ${processed} new`);
  } catch (err) {
    console.error('Error scanning inbox:', err.message);
  }
}

// ============================================================================
// Directory health check
// ============================================================================

function startDirHealthCheck(dirPath) {
  if (dirHealthInterval) clearInterval(dirHealthInterval);

  dirHealthInterval = setInterval(async () => {
    try {
      await access(dirPath, constants.R_OK);
      if (watcherState === 'dir_inaccessible') {
        console.log(`[Watcher] Directory ${dirPath} is accessible again`);
        watcherState = 'running';
        watcherError = null;
      }
    } catch {
      if (watcherState === 'running') {
        watcherState = 'dir_inaccessible';
        watcherError = `Directory became inaccessible: ${dirPath}`;
        console.warn(`[Watcher] ${watcherError}`);
      }
    }
  }, 30_000);
}

// ============================================================================
// Start watcher
// ============================================================================

export async function startWatcher() {
  const { config, loaded } = await loadConfig();

  const INGEST_DIR = process.env.INGEST_DIR || config.slidesDirContainer || '/data/inbox';
  const RAW_DIR = process.env.RAW_DIR || config.rawDirContainer || '/data/raw';
  const DERIVED_DIR = process.env.DERIVED_DIR || config.derivedDirContainer || '/data/derived';

  watcherIngestDir = INGEST_DIR;

  // Check if directory exists and is accessible
  try {
    await access(INGEST_DIR, constants.R_OK);
  } catch (err) {
    watcherState = 'needs_config';
    watcherError = `Inbox directory not accessible: ${INGEST_DIR}`;
    console.warn(`[Watcher] ${watcherError}`);
    console.warn('[Watcher] API will start in NEEDS_CONFIG mode. Configure via POST /v1/admin/config or run setup.js');
    startDirHealthCheck(INGEST_DIR);
    return null;
  }

  // The installer used to mount the scanner folder as the inbox too. The
  // scanner adapter already reads it in place, so watching it here would copy
  // every slide into raw/ (twice the disk) and process it twice.
  const SCANNER_DIR = process.env.SCANNER_DIR || '/scanner';
  if (process.env.SCANNER_ENABLED === 'true' && await isSameDirectory(INGEST_DIR, SCANNER_DIR)) {
    watcherState = 'scanner_dir';
    watcherError = null;
    console.log(`[Watcher] ${INGEST_DIR} is the scanner folder (${SCANNER_DIR}); left to the scanner adapter, watcher off`);
    return null;
  }

  await ensureDirectories(INGEST_DIR, RAW_DIR, DERIVED_DIR);

  // Clean up stale temp files from interrupted ingests
  try {
    const rawFiles = await readdir(RAW_DIR);
    const staleTemps = rawFiles.filter(f => f.startsWith('.ingest-') && f.endsWith('.tmp'));
    for (const tmp of staleTemps) {
      await unlink(join(RAW_DIR, tmp)).catch(() => {});
      console.log(`[ingest] Cleaned stale temp: ${tmp}`);
    }
  } catch {
    // RAW_DIR might not be readable yet
  }

  // Process any existing files first
  await scanExisting(INGEST_DIR);

  // Watch for new files
  const stableMs = (config.stableSeconds || 15) * 1000;
  console.log(`Watching ${INGEST_DIR} for new slides...`);
  console.log(`Stable seconds: ${config.stableSeconds || 15}s`);
  console.log(`Supported formats: ${SUPPORTED_EXTENSIONS.join(', ')}`);

  fsWatcher = watch(INGEST_DIR, async (eventType, filename) => {
    if (eventType === 'rename' && filename) {
      const filePath = join(INGEST_DIR, filename);
      // Initial delay proportional to stableSeconds
      setTimeout(() => processFile(filePath), stableMs * 0.25);
    }
  });

  watcherState = 'running';
  watcherError = null;

  startDirHealthCheck(INGEST_DIR);

  return fsWatcher;
}
