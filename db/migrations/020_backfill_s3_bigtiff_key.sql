-- Migration: 020_backfill_s3_bigtiff_key
-- A BigTIFF re-run whose upload answered ALREADY_READY wrote NULL over the
-- s3_bigtiff_key recorded by the first upload (fixed in the processor). The
-- slides stayed cloud_upload_status = 'done' without a key, and the scanner
-- cleanup, which requires the key, never touched their originals.
--
-- Evidence that the file is in Wasabi: the preview/published event of the
-- upload that did happen, already synced to the cloud, carries bigtiff_key
-- (the uploader only returns it after the multipart upload completed and the
-- cloud acknowledged /ready). Slides without such an event are left alone.

UPDATE slides s
   SET s3_bigtiff_key = ev.bigtiff_key
  FROM (
    SELECT DISTINCT ON (o.entity_id)
           substring(o.entity_id FROM 9) AS slide_id,
           o.payload->>'bigtiff_key'     AS bigtiff_key
      FROM outbox_events o
     WHERE o.entity_type = 'preview'
       AND o.op = 'published'
       AND o.synced_at IS NOT NULL
       AND o.payload->>'bigtiff_key' IS NOT NULL
     ORDER BY o.entity_id, o.created_at DESC
  ) ev
 WHERE s.id = ev.slide_id
   AND s.s3_bigtiff_key IS NULL
   AND s.pipeline_mode = 'bigtiff_iiif'
   AND s.cloud_upload_status = 'done';
