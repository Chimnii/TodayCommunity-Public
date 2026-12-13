-- Deploy the schema reader that accepts both names before applying this.
-- The cooldown lookup always uses status = 'blocked'. All run records
-- remain accessible through the source/id index and the table itself.
CREATE INDEX IF NOT EXISTS idx_crawl_runs_blocked
  ON crawl_runs (source_key, status, id DESC)
  WHERE status = 'blocked';
DROP INDEX IF EXISTS idx_crawl_runs_source_status_id;
