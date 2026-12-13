-- Only derived post-ID buckets. Migration 033 can rebuild them from posts.
DROP TRIGGER IF EXISTS archive_arrival_insert;
DROP TRIGGER IF EXISTS archive_arrival_delete;
DROP TRIGGER IF EXISTS archive_arrival_move;
DROP TABLE IF EXISTS archive_arrival_groups;
