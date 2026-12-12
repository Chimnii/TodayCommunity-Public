-- Deploy the compatible crawler preflight before applying this migration.
-- All score feeds merge per-archive index seeks. Preserve the global date
-- index used to rebuild the rank directory, plus all three scoped indexes.
DROP INDEX IF EXISTS idx_posts_active_upvotes;
DROP INDEX IF EXISTS idx_posts_active_comments;
