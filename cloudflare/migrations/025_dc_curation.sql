-- Only metadata for pending decisions is retained. Terminal keys prevent re-evaluation.
CREATE TABLE IF NOT EXISTS dc_curation_queue (
  source_key TEXT NOT NULL,
  external_post_id TEXT NOT NULL,
  stage TEXT NOT NULL CHECK(stage IN ('title','body','selected','skipped','excluded','approved','published','unavailable','review')),
  payload TEXT,
  available_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (source_key, external_post_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_dc_curation_pending
  ON dc_curation_queue(source_key,stage,available_at,external_post_id)
  WHERE payload IS NOT NULL;
CREATE TABLE IF NOT EXISTS dc_curation_clock (
  id INTEGER PRIMARY KEY CHECK(id=1),
  hour_utc TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dc_curation_cooldown (
  source_key TEXT PRIMARY KEY,
  until_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dc_manual_rule_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_key TEXT NOT NULL CHECK (length(rule_key) BETWEEN 1 AND 100),
  action TEXT NOT NULL CHECK (action IN ('set', 'retract')),
  rule_text TEXT CHECK (
    rule_text IS NULL OR length(rule_text) BETWEEN 1 AND 1000
  ),
  strength TEXT CHECK (strength IS NULL OR strength IN ('soft', 'strong')),
  actor TEXT NOT NULL CHECK (length(actor) BETWEEN 1 AND 200),
  idempotency_key TEXT NOT NULL UNIQUE
    CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  created_at TEXT NOT NULL CHECK (length(created_at) BETWEEN 1 AND 64),
  CHECK (
    (action = 'set' AND rule_text IS NOT NULL AND strength IS NOT NULL)
    OR
    (action = 'retract' AND rule_text IS NULL AND strength IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_dc_manual_rules_key
  ON dc_manual_rule_events (rule_key, id DESC);
