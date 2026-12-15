-- The primary remains the only authority on visibility, identity and ordering.
-- The separate display store must be verified and deployed before enabling.
CREATE TABLE IF NOT EXISTS post_archive_cursor (
  id INTEGER PRIMARY KEY CHECK(id=1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  after_id INTEGER NOT NULL DEFAULT 0 CHECK(after_id>=0),
  revisit_id INTEGER NOT NULL DEFAULT 0 CHECK(revisit_id>=0),
  hour_utc INTEGER NOT NULL DEFAULT 0,
  moved INTEGER NOT NULL DEFAULT 0,
  payload_bytes_saved INTEGER NOT NULL DEFAULT 0,
  archive_bytes INTEGER,
  checked_at TEXT
);
INSERT OR IGNORE INTO post_archive_cursor(id) VALUES (1);
