-- Title-only skips retain their identity and decision time in 256-ID blocks.
-- Existing queue rows are unchanged. Mandatory qualification always wins.
CREATE TABLE IF NOT EXISTS dc_title_receipts (
  source_key TEXT NOT NULL,
  block_id INTEGER NOT NULL CHECK(block_id>=0),
  decisions TEXT NOT NULL CHECK(json_valid(decisions) AND json_type(decisions)='object'),
  PRIMARY KEY (source_key,block_id)
) WITHOUT ROWID;
