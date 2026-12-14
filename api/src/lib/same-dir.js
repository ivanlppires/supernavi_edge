/**
 * Same-folder detection for bind mounts.
 *
 * Docker can mount one host folder at two container paths (e.g. the scanner
 * folder at both /data/inbox and /scanner). The paths differ, but stat()
 * reports the same device and inode for both, which is how we tell.
 */

import { stat as fsStat } from 'fs/promises';

/**
 * True when both paths are the same directory (same dev + ino).
 * Missing or unreadable paths are never "the same".
 *
 * @param {string} a
 * @param {string} b
 * @param {Function} [stat] injectable for tests
 * @returns {Promise<boolean>}
 */
export async function isSameDirectory(a, b, stat = fsStat) {
  if (!a || !b) return false;
  try {
    // bigint: Docker Desktop inodes exceed 2^53 and would lose precision as numbers
    const [sa, sb] = await Promise.all([stat(a, { bigint: true }), stat(b, { bigint: true })]);
    if (!sa.isDirectory() || !sb.isDirectory()) return false;
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}
