/**
 * S3 key of a slide's BigTIFF after an upload attempt.
 *
 * A re-run whose init answers ALREADY_READY uploads nothing and returns no key.
 * Writing that null over the key from the first upload made the slide look
 * as if it had never reached Wasabi (and kept the scanner cleanup away from
 * it). Prefer, in order: the key just uploaded, the key already recorded, the
 * cloud's canonical {s3Prefix}slide.tif.
 *
 * @param {{ bigtiffKey?: string, s3Prefix?: string }|null|undefined} uploadResult
 * @param {string|null|undefined} currentKey - slides.s3_bigtiff_key before the upload
 * @returns {string|null}
 */
export function resolveBigtiffKey(uploadResult, currentKey) {
  if (uploadResult?.bigtiffKey) return uploadResult.bigtiffKey;
  if (currentKey) return currentKey;
  if (uploadResult?.s3Prefix) return `${uploadResult.s3Prefix}slide.tif`;
  return null;
}
