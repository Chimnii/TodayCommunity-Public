-- Install before the new readers. Existing pages initially have no link
-- override. Each new page stores the exact source link for that timestamp.
-- If the other page also saw a post, only the winning timestamp can match.
ALTER TABLE fm_search_pages ADD COLUMN links TEXT NOT NULL DEFAULT '{}' CHECK (length(links)<=16384
    AND json_valid(links) AND json_type(links)='object');
DROP VIEW fm_search_times;
DROP TRIGGER fm_search_leave;
DROP TRIGGER fm_search_clear;

-- Links are keyed by observation time, then by post ID. An old writer
-- that only updates the stamp can never apply links from a different time.
-- Merge the older map first. Selecting this one value in an uncorrelated
-- subquery keeps both search rows out of the page scan.
CREATE VIEW IF NOT EXISTS fm_search_times AS
SELECT CASE
    WHEN first.observed_at IS NULL THEN coalesce(second.stamps,'{}')
    WHEN second.observed_at IS NULL THEN first.stamps
    WHEN first.observed_at>second.observed_at THEN json_patch(second.stamps,first.stamps)
    ELSE json_patch(first.stamps,second.stamps)
  END AS stamps,
  json_patch(coalesce(first.links,'{}'),coalesce(second.links,'{}')) AS links
FROM (SELECT 1)
LEFT JOIN fm_search_pages first ON first.source_key='fmkorea-best-munich-search'
LEFT JOIN fm_search_pages second ON second.source_key='fmkorea-best-bayern-search';

-- Before a post leaves a page, retain its exact last observation. A more
-- recent physical update from another feed always wins. Rollback uses DELETE.
-- Keep the archive check as a residual predicate. Otherwise SQLite may
-- prefer the entire archive index range to the bounded list of post IDs.
CREATE TRIGGER IF NOT EXISTS fm_search_leave
AFTER UPDATE ON fm_search_pages
BEGIN
  UPDATE posts SET last_seen_at=OLD.observed_at,
    post_url=coalesce(json_extract(OLD.links,'$."'||OLD.observed_at||'"."'||id||'"'),post_url),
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
    post_url=coalesce(json_extract(OLD.links,'$."'||OLD.observed_at||'"."'||id||'"'),post_url),
    fetched_at=CASE WHEN fetched_at='=' THEN '=' ELSE OLD.observed_at END
  WHERE id IN (SELECT CAST(key AS INTEGER) FROM json_each(OLD.stamps))
    AND CASE WHEN archive_key='fmkorea-munich' THEN 1 ELSE 0 END
    AND last_seen_at<OLD.observed_at
    AND post_url NOT GLOB 'd1p[12]:*';
END;
