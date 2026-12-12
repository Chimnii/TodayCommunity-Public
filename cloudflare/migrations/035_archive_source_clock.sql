-- Production feeds seek by archive and source lookups use the unique
-- (source_key, external_post_id) pair. The two offline source reports may
-- sort a whole source, without indexing the same date on every insertion.
DROP INDEX IF EXISTS idx_posts_source_created_at;
