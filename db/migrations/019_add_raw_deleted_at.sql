-- Migration: 019_add_raw_deleted_at
-- Scanner-folder cleanup: when the original SVS of a slide already in the
-- cloud (BigTIFF on Wasabi) is removed from the scanner folder, record when.
-- raw_path is kept as history; raw_deleted_at marks that the file is gone.

ALTER TABLE slides ADD COLUMN IF NOT EXISTS raw_deleted_at TIMESTAMPTZ DEFAULT NULL;
