-- Keep the key lookup independent of ANALYZE and archive size. A bare
-- archive_key predicate can make SQLite walk every key in the archive
-- instead of seeking the few ids coming out of the JSON list. The guard
-- is still checked on each post. SQLite disallows NOT INDEXED in triggers.
DROP TRIGGER IF EXISTS fm_search_leave;
DROP TRIGGER IF EXISTS fm_search_clear;

CREATE TRIGGER IF NOT EXISTS fm_search_leave
AFTER UPDATE ON fm_search_pages
BEGIN
  UPDATE posts SET last_seen_at=OLD.observed_at,
    fetched_at=CASE WHEN fetched_at='=' THEN '=' ELSE OLD.observed_at END
  WHERE id IN (SELECT CAST(key AS INTEGER) FROM json_each(OLD.stamps)
      WHERE json_type(NEW.stamps,'$."'||key||'"') IS NULL)
    AND CASE WHEN archive_key='fmkorea-munich' THEN 1 ELSE 0 END
    AND last_seen_at<OLD.observed_at
    AND post_url NOT GLOB 'd1p[12]:*';
END;

CREATE TRIGGER IF NOT EXISTS fm_search_clear
AFTER DELETE ON fm_search_pages
BEGIN
  UPDATE posts SET last_seen_at=OLD.observed_at,
    fetched_at=CASE WHEN fetched_at='=' THEN '=' ELSE OLD.observed_at END
  WHERE id IN (SELECT CAST(key AS INTEGER) FROM json_each(OLD.stamps))
    AND CASE WHEN archive_key='fmkorea-munich' THEN 1 ELSE 0 END
    AND last_seen_at<OLD.observed_at
    AND post_url NOT GLOB 'd1p[12]:*';
END;
