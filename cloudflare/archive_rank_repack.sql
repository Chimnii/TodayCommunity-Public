-- One D1 batch. Bind the same group key to parameter ?1.
-- Use the maintenance runner so the workspace and replacements commit together.
DELETE FROM archive_rank_build
;
-- next statement
INSERT INTO archive_rank_build(group_key, entry, cells)
  WITH scope AS MATERIALIZED (SELECT revision + 1 AS revision, edge.lower_at, edge.lower_id
       FROM archive_rank_state CROSS JOIN archive_rank_groups AS g
       JOIN archive_rank_boundaries AS edge ON (edge.lower_at, edge.lower_id) = (
         SELECT lower_at, lower_id FROM archive_rank_boundaries WHERE group_key = g.group_key
         ORDER BY lower_at, lower_id LIMIT 1
       )
       WHERE id = 1 AND mode IN ('validating', 'public') AND g.needs_work = 1 AND g.group_key = ?1
         AND (SELECT SUM(json_extract(value, '$[2]')) FROM json_each(g.cells_json)) <= 8192),
  numbered AS MATERIALIZED (
    SELECT created_at, id, archive_key,
           (row_number() OVER (ORDER BY created_at, id) - 1) / 16 AS cell
    FROM (WITH upper_edge AS MATERIALIZED (
         SELECT b.lower_at, b.lower_id FROM scope CROSS JOIN archive_rank_boundaries AS b
         WHERE (b.lower_at, b.lower_id) > (scope.lower_at, scope.lower_id)
           AND b.group_key <> ?1
         ORDER BY b.lower_at, b.lower_id LIMIT 1
       ), bounds AS MATERIALIZED (
         SELECT scope.lower_at, scope.lower_id, COALESCE(upper_edge.lower_at, char(1114111)) AS upper_at,
           COALESCE(upper_edge.lower_id, 0) AS upper_id FROM scope LEFT JOIN upper_edge ON 1
       )
       SELECT p.created_at, p.id, p.archive_key FROM bounds CROSS JOIN posts AS p INDEXED BY idx_posts_active_created
       WHERE p.status = 'active' AND p.created_at = bounds.lower_at AND p.id >= bounds.lower_id
         AND p.id < CASE WHEN bounds.lower_at = bounds.upper_at THEN bounds.upper_id ELSE 9007199254740992 END
       UNION ALL
       SELECT p.created_at, p.id, p.archive_key FROM bounds CROSS JOIN posts AS p INDEXED BY idx_posts_active_created
       WHERE p.status = 'active' AND p.created_at > bounds.lower_at AND p.created_at < bounds.upper_at
       UNION ALL
       SELECT p.created_at, p.id, p.archive_key FROM bounds CROSS JOIN posts AS p INDEXED BY idx_posts_active_created
       WHERE p.status = 'active' AND bounds.lower_at < bounds.upper_at
         AND p.created_at = bounds.upper_at AND p.id < bounds.upper_id
       LIMIT 8193)
  ),
  sliced AS (
    SELECT cell / 64 AS part, cell % 64 AS slot, archive_key, COUNT(*) AS n
    FROM numbered GROUP BY cell, archive_key
  ),
  cell_stats AS (
    SELECT part, slot, SUM(n) AS n, json_group_object('a' || hex(archive_key), n) AS archives
    FROM sliced GROUP BY part, slot
  ),
  group_counts AS (
    SELECT part, json_group_object('a' || hex(archive_key), n) AS archives FROM (
      SELECT part, archive_key, SUM(n) AS n FROM sliced GROUP BY part, archive_key
    ) GROUP BY part
  ),
  cell_starts AS (
    SELECT cell, created_at, id FROM (
      SELECT *, row_number() OVER (PARTITION BY cell ORDER BY created_at, id) AS position
      FROM numbered
    ) WHERE position = 1
  ),
  cells AS (
    SELECT part, slot,
      CASE WHEN part = 0 AND slot = 0 THEN scope.lower_at ELSE created_at END AS lower_at,
      CASE WHEN part = 0 AND slot = 0 THEN scope.lower_id ELSE id END AS lower_id,
      n, archives
    FROM cell_stats JOIN cell_starts ON cell = part * 64 + slot CROSS JOIN scope
    UNION ALL
    SELECT 0, 0, lower_at, lower_id, 0, '{}' FROM scope WHERE NOT EXISTS (SELECT 1 FROM numbered)
  )
  SELECT 'g' || revision || '_' || part,
     json_array(MAX(CASE WHEN slot = 0 THEN cells.lower_at END),
                MAX(CASE WHEN slot = 0 THEN cells.lower_id END), json(COALESCE(group_counts.archives, '{}'))),
     json_group_object('c' || slot, json_array(cells.lower_at, cells.lower_id, n, json(cells.archives)))
  FROM cells LEFT JOIN group_counts USING (part) CROSS JOIN scope
  GROUP BY part
;
-- next statement
UPDATE archive_rank_state SET mode = 'off', revision = revision + 1
      WHERE id = 1 AND EXISTS (SELECT 1 FROM archive_rank_build)
      AND ((
        SELECT COALESCE(SUM(json_extract(value, '$[2]')), 0)
        FROM archive_rank_groups, json_each(cells_json) WHERE group_key = ?1
      ) <> (
        SELECT COALESCE(SUM(json_extract(j.value, '$[2]')), 0)
        FROM archive_rank_build, json_each(cells) AS j
      ) OR EXISTS (
        WITH replacement AS (
          SELECT j.key, SUM(j.value) AS n
          FROM archive_rank_build, json_each(entry, '$[2]') AS j GROUP BY j.key
        ), previous AS (
          SELECT key, value AS n FROM json_each(groups_json, '$.' || ?1 || '[2]')
        )
        SELECT 1 FROM replacement FULL JOIN previous USING (key)
        WHERE COALESCE(replacement.n, 0) <> COALESCE(previous.n, 0)
      ))
;
-- next statement
DELETE FROM archive_rank_build WHERE (SELECT mode FROM archive_rank_state WHERE id = 1) = 'off'
;
-- next statement
DELETE FROM archive_rank_boundaries WHERE group_key = ?1 AND EXISTS (SELECT 1 FROM archive_rank_build)
;
-- next statement
DELETE FROM archive_rank_groups WHERE group_key = ?1 AND EXISTS (SELECT 1 FROM archive_rank_build)
;
-- next statement
INSERT INTO archive_rank_groups(group_key, cells_json)
  SELECT group_key, cells FROM archive_rank_build
;
-- next statement
INSERT INTO archive_rank_boundaries(lower_at, lower_id, group_key, cell_key)
  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), group_key, key
  FROM archive_rank_build, json_each(cells)
;
-- next statement
UPDATE archive_rank_state SET revision = revision + 1,
      groups_json = json_patch(json_remove(groups_json, '$.' || ?1), (SELECT json_group_object(group_key, json(entry)) FROM archive_rank_build))
      WHERE id = 1 AND EXISTS (SELECT 1 FROM archive_rank_build)
;
-- next statement
DELETE FROM archive_rank_build
;
-- next statement
SELECT mode, NOT EXISTS (SELECT 1 FROM archive_rank_groups WHERE group_key = ?1) AS repacked
      FROM archive_rank_state WHERE id = 1
;
