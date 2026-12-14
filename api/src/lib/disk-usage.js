/**
 * Free/total space of the folders the edge writes to, for /v1/health.
 *
 *   scanner → SCANNER_DIR (on Windows, the host drive with the Motic folder)
 *   data    → TILES_HOT_DIR (Docker volume: the Docker VM disk, where the
 *             BigTIFF temp files are written)
 *
 * Only sizes are reported, never paths' contents.
 */

import { statfs as fsStatfs } from 'fs/promises';

/**
 * @returns {Promise<{ freeBytes: number, totalBytes: number, freePercent: number } | null>}
 */
export async function diskUsage(dir, statfs = fsStatfs) {
  try {
    const s = await statfs(dir);
    const totalBytes = Number(s.blocks) * Number(s.bsize);
    const freeBytes = Number(s.bavail) * Number(s.bsize);
    if (!totalBytes) return null;
    return { freeBytes, totalBytes, freePercent: Math.round((freeBytes / totalBytes) * 1000) / 10 };
  } catch {
    return null;
  }
}

export async function edgeDiskUsage() {
  const [scanner, data] = await Promise.all([
    process.env.SCANNER_ENABLED === 'true' ? diskUsage(process.env.SCANNER_DIR || '/scanner') : null,
    diskUsage(process.env.TILES_HOT_DIR || '/data/tiles_hot'),
  ]);
  return { scanner, data };
}
