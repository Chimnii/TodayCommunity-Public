-- Deploy the scoped rank maintenance SQL and schema readers first.
-- The per-archive time index serves both feed queries and directory maintenance.
DROP INDEX IF EXISTS idx_posts_active_created;
