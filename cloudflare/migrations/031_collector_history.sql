-- Compact immutable copies of older collector metadata. No article or
-- account data is moved. Both lanes stay disabled until explicitly seeded.
CREATE TABLE IF NOT EXISTS collector_history_cursor (
  family TEXT PRIMARY KEY CHECK(family IN ('crawl','inventory')),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  after_id INTEGER NOT NULL DEFAULT 0 CHECK(after_id>=0),
  through_id INTEGER CHECK(through_id>=0),
  hour_utc INTEGER NOT NULL DEFAULT -1,
  archived_rows INTEGER NOT NULL DEFAULT 0,
  original_bytes INTEGER NOT NULL DEFAULT 0,
  secondary_bytes INTEGER,
  checked_at TEXT
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS collector_history_blocks (
  block_hash TEXT PRIMARY KEY NOT NULL CHECK(length(block_hash)=64),
  family TEXT NOT NULL REFERENCES collector_history_cursor(family),
  first_id INTEGER NOT NULL,
  last_id INTEGER NOT NULL CHECK(last_id>=first_id),
  row_count INTEGER NOT NULL CHECK(row_count BETWEEN 1 AND 64),
  packed_json TEXT NOT NULL CHECK(json_valid(packed_json)),
  remote_ref TEXT NOT NULL CHECK(json_valid(remote_ref)),
  archived_at TEXT NOT NULL,
  restored_at TEXT
);
CREATE TRIGGER IF NOT EXISTS collector_history_immutable
BEFORE UPDATE OF block_hash,family,first_id,last_id,row_count,packed_json,remote_ref,archived_at ON collector_history_blocks
BEGIN
  SELECT RAISE(ABORT,'immutable collector history');
END;
CREATE TRIGGER IF NOT EXISTS collector_history_keep
BEFORE DELETE ON collector_history_blocks
BEGIN
  SELECT RAISE(ABORT,'preserve collector history');
END;
CREATE TRIGGER IF NOT EXISTS collector_history_no_replace
BEFORE INSERT ON collector_history_blocks
WHEN EXISTS (SELECT 1 FROM collector_history_blocks WHERE block_hash=NEW.block_hash)
BEGIN
  SELECT RAISE(ABORT,'cannot replace collector history');
END;

CREATE TABLE IF NOT EXISTS ai_practice_held (
  item_id TEXT PRIMARY KEY,
  source_key TEXT NOT NULL REFERENCES sources(source_key),
  block_hash TEXT NOT NULL REFERENCES collector_history_blocks(block_hash)
) WITHOUT ROWID;

-- A genuine current listing becomes active normally. Its older observation
-- remains intact in the block but counts only once in the inventory.
CREATE TRIGGER IF NOT EXISTS ai_held_return
AFTER INSERT ON ai_practice_queue
WHEN EXISTS (SELECT 1 FROM ai_practice_held WHERE item_id=NEW.item_id)
BEGIN
  DELETE FROM ai_practice_held WHERE item_id=NEW.item_id;
END;

INSERT INTO collector_history_cursor(family) VALUES('crawl') ON CONFLICT(family) DO NOTHING;
INSERT INTO collector_history_cursor(family,through_id)
  VALUES('inventory',coalesce((SELECT max(rowid) FROM ai_practice_queue),0))
  ON CONFLICT(family) DO NOTHING;
