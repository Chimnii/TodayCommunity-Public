-- Applying the schema leaves indexing off. Build/verify the side index before serving it.
CREATE TABLE IF NOT EXISTS archive_rank_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode IN ('off', 'validating', 'public')),
  revision INTEGER NOT NULL DEFAULT 0,
  groups_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(groups_json))
);
INSERT OR IGNORE INTO archive_rank_state(id, mode) VALUES (1, 'off');

CREATE TABLE IF NOT EXISTS archive_rank_groups (
  group_key TEXT PRIMARY KEY,
  cells_json TEXT NOT NULL CHECK (json_valid(cells_json)),
  needs_work INTEGER NOT NULL DEFAULT 0 CHECK (needs_work IN (0, 1))
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_archive_rank_work ON archive_rank_groups(group_key) WHERE needs_work = 1;

CREATE TABLE IF NOT EXISTS archive_rank_boundaries (
  lower_at TEXT NOT NULL,
  lower_id INTEGER NOT NULL,
  group_key TEXT NOT NULL,
  cell_key TEXT NOT NULL,
  PRIMARY KEY(lower_at, lower_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_archive_rank_group_boundary ON archive_rank_boundaries(group_key);

-- The rebuild batch writes and clears this workspace in the same transaction.
CREATE TABLE IF NOT EXISTS archive_rank_build (
  group_key TEXT PRIMARY KEY,
  entry TEXT NOT NULL,
  cells TEXT NOT NULL
) WITHOUT ROWID;

-- A view shares the delta operation without writing a persistent event log.
-- Object keys are hex-encoded so even archive names with punctuation are safe JSON paths.
CREATE VIEW IF NOT EXISTS archive_rank_delta AS
SELECT NULL AS group_key, NULL AS cell_key, NULL AS lower_at, NULL AS lower_id,
  NULL AS archive_key, NULL AS amount WHERE 0;

CREATE TRIGGER IF NOT EXISTS archive_rank_apply_delta
INSTEAD OF INSERT ON archive_rank_delta
BEGIN
  UPDATE archive_rank_state SET mode = 'off', revision = revision + 1
  WHERE id = 1 AND mode IN ('validating', 'public')
    AND NOT EXISTS (
      SELECT 1 FROM archive_rank_groups
      WHERE group_key = NEW.group_key
        AND json_extract(cells_json, '$.' || NEW.cell_key || '[0]') = NEW.lower_at
        AND json_extract(cells_json, '$.' || NEW.cell_key || '[1]') = NEW.lower_id
        AND (NEW.cell_key <> 'c0' OR (
          json_extract(groups_json, '$.' || NEW.group_key || '[0]') = NEW.lower_at
          AND json_extract(groups_json, '$.' || NEW.group_key || '[1]') = NEW.lower_id))
        AND json_type(cells_json, '$.' || NEW.cell_key || '[2]') = 'integer'
        AND json_type(cells_json, '$.' || NEW.cell_key || '[3]') = 'object'
        AND json_type(groups_json, '$.' || NEW.group_key || '[2]') = 'object'
        AND json_extract(cells_json, '$.' || NEW.cell_key || '[2]') + NEW.amount >= 0
        AND COALESCE(json_type(cells_json, '$.' || NEW.cell_key || '[3].a' || hex(NEW.archive_key)), 'integer') = 'integer'
        AND COALESCE(json_type(groups_json, '$.' || NEW.group_key || '[2].a' || hex(NEW.archive_key)), 'integer') = 'integer'
        AND COALESCE(json_extract(cells_json, '$.' || NEW.cell_key || '[3].a' || hex(NEW.archive_key)), 0) + NEW.amount >= 0
        AND COALESCE(json_extract(groups_json, '$.' || NEW.group_key || '[2].a' || hex(NEW.archive_key)), 0) + NEW.amount >= 0
    );

  UPDATE archive_rank_groups SET
    cells_json = json_set(cells_json,
      '$.' || NEW.cell_key || '[2]', json_extract(cells_json, '$.' || NEW.cell_key || '[2]') + NEW.amount,
      '$.' || NEW.cell_key || '[3].a' || hex(NEW.archive_key),
      COALESCE(json_extract(cells_json, '$.' || NEW.cell_key || '[3].a' || hex(NEW.archive_key)), 0) + NEW.amount),
    needs_work = CASE
      WHEN json_extract(cells_json, '$.' || NEW.cell_key || '[2]') + NEW.amount > 32
        OR (NEW.amount = -1 AND json_extract(cells_json, '$.' || NEW.cell_key || '[2]') = 8)
      THEN 1 ELSE needs_work END
  WHERE group_key = NEW.group_key
    AND (SELECT mode FROM archive_rank_state WHERE id = 1) IN ('validating', 'public');

  UPDATE archive_rank_state SET
    groups_json = json_set(groups_json, '$.' || NEW.group_key || '[2].a' || hex(NEW.archive_key),
      COALESCE(json_extract(groups_json, '$.' || NEW.group_key || '[2].a' || hex(NEW.archive_key)), 0) + NEW.amount),
    revision = revision + 1
  WHERE id = 1 AND mode IN ('validating', 'public');
END;

CREATE TRIGGER IF NOT EXISTS archive_rank_post_insert AFTER INSERT ON posts
WHEN NEW.status = 'active'
 AND (SELECT mode FROM archive_rank_state WHERE id = 1) IN ('validating', 'public')
BEGIN
  INSERT INTO archive_rank_delta
  SELECT b.group_key, b.cell_key, b.lower_at, b.lower_id, NEW.archive_key, 1
  FROM (SELECT 1) LEFT JOIN archive_rank_boundaries AS b
    ON (b.lower_at, b.lower_id) = (
      SELECT lower_at, lower_id FROM archive_rank_boundaries
      WHERE (lower_at, lower_id) <= (NEW.created_at, NEW.id)
      ORDER BY lower_at DESC, lower_id DESC LIMIT 1
    );
END;

CREATE TRIGGER IF NOT EXISTS archive_rank_post_delete AFTER DELETE ON posts
WHEN OLD.status = 'active'
 AND (SELECT mode FROM archive_rank_state WHERE id = 1) IN ('validating', 'public')
BEGIN
  INSERT INTO archive_rank_delta
  SELECT b.group_key, b.cell_key, b.lower_at, b.lower_id, OLD.archive_key, -1
  FROM (SELECT 1) LEFT JOIN archive_rank_boundaries AS b
    ON (b.lower_at, b.lower_id) = (
      SELECT lower_at, lower_id FROM archive_rank_boundaries
      WHERE (lower_at, lower_id) <= (OLD.created_at, OLD.id)
      ORDER BY lower_at DESC, lower_id DESC LIMIT 1
    );
END;

CREATE TRIGGER IF NOT EXISTS archive_rank_post_update
AFTER UPDATE OF status, created_at, archive_key, id ON posts
WHEN (OLD.status = 'active' OR NEW.status = 'active')
 AND (OLD.status IS NOT NEW.status OR OLD.created_at IS NOT NEW.created_at
      OR OLD.archive_key IS NOT NEW.archive_key OR OLD.id IS NOT NEW.id)
 AND (SELECT mode FROM archive_rank_state WHERE id = 1) IN ('validating', 'public')
BEGIN
  INSERT INTO archive_rank_delta
  SELECT group_key, cell_key, lower_at, lower_id, archive_key, SUM(amount)
  FROM (
    SELECT b.group_key, b.cell_key, b.lower_at, b.lower_id, OLD.archive_key AS archive_key, -1 AS amount
    FROM (SELECT 1) LEFT JOIN archive_rank_boundaries AS b
      ON (b.lower_at, b.lower_id) = (
        SELECT lower_at, lower_id FROM archive_rank_boundaries
        WHERE (lower_at, lower_id) <= (OLD.created_at, OLD.id)
        ORDER BY lower_at DESC, lower_id DESC LIMIT 1
      )
    WHERE OLD.status = 'active'
    UNION ALL
    SELECT b.group_key, b.cell_key, b.lower_at, b.lower_id, NEW.archive_key, 1
    FROM (SELECT 1) LEFT JOIN archive_rank_boundaries AS b
      ON (b.lower_at, b.lower_id) = (
        SELECT lower_at, lower_id FROM archive_rank_boundaries
        WHERE (lower_at, lower_id) <= (NEW.created_at, NEW.id)
        ORDER BY lower_at DESC, lower_id DESC LIMIT 1
      )
    WHERE NEW.status = 'active'
  )
  GROUP BY group_key, cell_key, lower_at, lower_id, archive_key
  HAVING SUM(amount) <> 0 OR cell_key IS NULL;
END;
