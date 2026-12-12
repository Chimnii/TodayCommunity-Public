-- Pending, first-observation DC titles only. Each entry keeps the first
-- available timestamp and exact payload. All body and final decisions still
-- follow the ordinary per-post queue. Empty packs have no further purpose.
CREATE TABLE IF NOT EXISTS dc_pending_titles (
  source_key TEXT NOT NULL,
  block_id INTEGER NOT NULL CHECK(block_id>=0),
  entries TEXT NOT NULL CHECK(json_valid(entries) AND json_type(entries)='object'),
  PRIMARY KEY (source_key,block_id)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS dc_pending_titles_drained
AFTER UPDATE OF entries ON dc_pending_titles WHEN NEW.entries='{}'
BEGIN
  DELETE FROM dc_pending_titles
    WHERE source_key=NEW.source_key AND block_id=NEW.block_id AND entries='{}';
END;

-- Covers mandatory promotions, model-selected items, and old writers.
-- Any surviving per-post state takes precedence over pending title data.
CREATE TRIGGER IF NOT EXISTS dc_pending_title_promoted
AFTER INSERT ON dc_curation_queue
BEGIN
  UPDATE dc_pending_titles
    SET entries=json_remove(entries,'$."' || NEW.external_post_id || '"')
    WHERE source_key=NEW.source_key AND block_id=CAST(NEW.external_post_id AS INTEGER)/256
      AND NEW.external_post_id NOT GLOB '*[^0-9]*'
      AND json_type(entries,'$."' || NEW.external_post_id || '"') IS NOT NULL;
END;
