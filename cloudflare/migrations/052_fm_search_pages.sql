-- Two bounded FM search results. The observation follows post IDs, even
-- when the other search or the board first published the same post.
CREATE TABLE IF NOT EXISTS fm_search_pages (
  source_key TEXT PRIMARY KEY CHECK (source_key IN
    ('fmkorea-best-munich-search','fmkorea-best-bayern-search')),
  observed_at TEXT NOT NULL CHECK (length(observed_at)=20 AND
    observed_at IS strftime('%Y-%m-%dT%H:%M:%SZ',observed_at)),
  stamps TEXT NOT NULL CHECK (length(stamps) BETWEEN 3 AND 1536
    AND json_valid(stamps) AND json_type(stamps)='object')
) WITHOUT ROWID;

-- Merge the older map first. Selecting this one value in an uncorrelated
-- subquery keeps both search rows out of the page scan.
CREATE VIEW IF NOT EXISTS fm_search_times AS
SELECT CASE
    WHEN first.observed_at IS NULL THEN coalesce(second.stamps,'{}')
    WHEN second.observed_at IS NULL THEN first.stamps
    WHEN first.observed_at>second.observed_at THEN json_patch(second.stamps,first.stamps)
    ELSE json_patch(first.stamps,second.stamps)
  END AS stamps
FROM (SELECT 1)
LEFT JOIN fm_search_pages first ON first.source_key='fmkorea-best-munich-search'
LEFT JOIN fm_search_pages second ON second.source_key='fmkorea-best-bayern-search';

-- Before a post leaves a page, retain its exact last observation. A more
-- recent physical update from another feed always wins. Rollback uses DELETE.
CREATE TRIGGER IF NOT EXISTS fm_search_leave
AFTER UPDATE ON fm_search_pages
BEGIN
  UPDATE posts SET last_seen_at=OLD.observed_at,
    fetched_at=CASE WHEN fetched_at='=' THEN '=' ELSE OLD.observed_at END
  WHERE id IN (SELECT CAST(key AS INTEGER) FROM json_each(OLD.stamps)
      WHERE json_type(NEW.stamps,'$."'||key||'"') IS NULL)
    AND archive_key='fmkorea-munich' AND last_seen_at<OLD.observed_at
    AND post_url NOT GLOB 'd1p[12]:*';
END;

CREATE TRIGGER IF NOT EXISTS fm_search_clear
AFTER DELETE ON fm_search_pages
BEGIN
  UPDATE posts SET last_seen_at=OLD.observed_at,
    fetched_at=CASE WHEN fetched_at='=' THEN '=' ELSE OLD.observed_at END
  WHERE id IN (SELECT CAST(key AS INTEGER) FROM json_each(OLD.stamps))
    AND archive_key='fmkorea-munich' AND last_seen_at<OLD.observed_at
    AND post_url NOT GLOB 'd1p[12]:*';
END;
