-- S-40 (D-69, D-212, arch:media, root invariant 13): clears the phone's thumbnail from photos
-- published before S-40.
--
-- 20261225212843_s40_privacy_and_key_safety.sql added media_public_thumb_not_upload_check as NOT
-- VALID, meaning to leave those rows alone. Postgres still checks a NOT VALID constraint on every
-- later update of a row, whichever column changes. So a row whose public_thumb_key was its
-- upload_thumb_key could not be deleted (delete_media, D-130) or taken out of the album after a
-- job's final failure (processed_at = null, D-108).
--
-- Deploy S-40's worker before pushing this. An older worker answers these jobs with the phone's
-- thumbnail again, which the constraint refuses, and the third failure unpublishes the photo.
--
-- No table, policy, function or signature changes. Running it twice changes nothing.

-- The image endpoint already refuses the phone's thumbnail, so an empty key shows a phone nothing
-- different. blur_region cuts a thumbnail from the stored photo and keeps every blurred region.
-- Only a photo in the album gets the job, because blur_region also publishes an unpublished photo.
with cleared as (
  update public.media m
  set public_thumb_key = null
  where m.public_thumb_key = m.upload_thumb_key
  returning m.id, m.processed_at is not null and m.deleted_at is null as in_album
)
select count(public.enqueue_blur_region(c.id)) as jobs_sent
from cleared c
where c.in_album;

alter table public.media validate constraint media_public_thumb_not_upload_check;
