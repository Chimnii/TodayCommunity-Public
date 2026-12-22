-- One D1 batch. Bind the same group key to parameter ?1.
-- Use the maintenance runner so the workspace and replacements commit together.
DELETE FROM archive_rank_build
;
-- next statement
-- If only the newest cell overflows, keep every existing boundary. The
-- directory, its per-archive totals and all older cells stay identical.
-- A rejected candidate leaves needs_work set for the full repack below.
INSERT INTO archive_rank_build(group_key, entry, cells)
  WITH tip AS MATERIALIZED (
    SELECT group_key, cell_key, lower_at, lower_id FROM archive_rank_boundaries
    ORDER BY lower_at DESC, lower_id DESC LIMIT 1
  ), target AS MATERIALIZED (
    SELECT t.*, g.cells_json, CAST(substr(t.cell_key, 2) AS INTEGER) AS slot,
      json_extract(g.cells_json, '$.' || t.cell_key) AS tail,
      json_extract(s.groups_json, '$.' || t.group_key) AS entry
    FROM tip t CROSS JOIN archive_rank_groups g CROSS JOIN archive_rank_state s
    WHERE t.group_key = ?1 AND g.group_key = t.group_key AND g.needs_work = 1
      AND s.id = 1 AND s.mode IN ('validating','public')
  ), eligible AS MATERIALIZED (
    SELECT *, json_extract(entry,'$[0]') AS start_at, json_extract(entry,'$[1]') AS start_id
    FROM target
    WHERE slot BETWEEN 4 AND 61 AND cell_key = 'c' || slot
      AND json_type(tail,'$[2]') = 'integer'
      AND json_extract(tail,'$[2]') BETWEEN 33 AND 96
      AND slot + (json_extract(tail,'$[2]') - 1) / 16 < 64
      AND json_extract(tail,'$[0]') = lower_at AND json_extract(tail,'$[1]') = lower_id
      AND json_extract(entry,'$[0]') = json_extract(cells_json,'$.c0[0]')
      AND json_extract(entry,'$[1]') = json_extract(cells_json,'$.c0[1]')
      AND (SELECT count(*) FROM json_each(cells_json)) = slot + 1
      AND NOT EXISTS (
        SELECT 1 FROM json_each(cells_json) j
        WHERE j.key <> cell_key AND (
          json_type(j.value,'$[2]') IS NOT 'integer' OR json_extract(j.value,'$[2]') NOT BETWEEN 8 AND 32
          OR j.key <> 'c' || CAST(substr(j.key, 2) AS INTEGER)
          OR CAST(substr(j.key, 2) AS INTEGER) NOT BETWEEN 0 AND slot - 1
          OR NOT EXISTS (
            SELECT 1 FROM archive_rank_boundaries b
            WHERE b.lower_at = json_extract(j.value,'$[0]') AND b.lower_id = json_extract(j.value,'$[1]')
              AND b.group_key = target.group_key AND b.cell_key = j.key
          )
        )
      )
  ), ready AS MATERIALIZED (
    -- Leave the directory's wire keys intact. The empty first boundary
    -- precedes the earliest timestamp supported by SQLite.
    SELECT *, CASE WHEN start_at = '' THEN -62167219201
           WHEN substr(start_at,1,1) = 'U' THEN CAST(substr(start_at,2) AS INTEGER)
           ELSE unixepoch(start_at) END AS start_s,
       CASE WHEN lower_at = '' THEN -62167219201
           WHEN substr(lower_at,1,1) = 'U' THEN CAST(substr(lower_at,2) AS INTEGER)
           ELSE unixepoch(lower_at) END AS lower_s
    FROM eligible
  ), observed AS MATERIALIZED (
    -- Count every archive, including private archives. Split timestamp ties.
    SELECT a.archive_key, (SELECT count(*) FROM (
      SELECT 1 FROM posts p INDEXED BY idx_posts_order_created_at
      WHERE p.archive_slot = a.archive_slot AND p.archive_key = a.archive_key AND p.status = 'active'
        AND p.order_s = r.start_s AND p.order_id >= r.start_id
      UNION ALL
      SELECT 1 FROM posts p INDEXED BY idx_posts_order_created_at
      WHERE p.archive_slot = a.archive_slot AND p.archive_key = a.archive_key AND p.status = 'active' AND p.order_s > r.start_s
      LIMIT 2049
    )) AS n
    FROM ready r CROSS JOIN archives a
  ), tail_rows AS MATERIALIZED (
    SELECT created_at, id, archive_key, (row_number() OVER (ORDER BY created_at,id) - 1) AS pos
    FROM (
      -- Seek once per archive, including private archives. The bounded
      -- result is ordered globally by the outer window, not by archive.
      SELECT p.created_at, p.id, p.archive_key FROM ready r CROSS JOIN archives a
      CROSS JOIN posts p INDEXED BY idx_posts_order_created_at
      WHERE p.archive_slot = a.archive_slot AND p.archive_key = a.archive_key AND p.status = 'active'
        AND p.order_s = r.lower_s AND p.order_id >= r.lower_id
      UNION ALL
      SELECT p.created_at, p.id, p.archive_key FROM ready r CROSS JOIN archives a
      CROSS JOIN posts p INDEXED BY idx_posts_order_created_at
      WHERE p.archive_slot = a.archive_slot AND p.archive_key = a.archive_key AND p.status = 'active' AND p.order_s > r.lower_s
      LIMIT 97
    )
  ), checks AS (
    SELECT 'a' || hex(archive_key) AS k, n AS delta, 0 AS last, 0 AS stored FROM observed
    UNION ALL SELECT key, -value, 0, -value FROM ready, json_each(entry,'$[2]')
    UNION ALL SELECT 'a' || hex(archive_key), 0, count(*), 0 FROM tail_rows GROUP BY archive_key
    UNION ALL SELECT key, 0, -value, 0 FROM ready, json_each(tail,'$[3]')
    UNION ALL SELECT a.key, 0, 0, a.value FROM ready, json_each(cells_json) j, json_each(j.value,'$[3]') a
  ), distribution AS (
    SELECT pos / 16 AS part, archive_key, count(*) AS n,
      max(CASE WHEN pos % 16 = 0 THEN created_at END) AS first_at,
      max(CASE WHEN pos % 16 = 0 THEN id END) AS first_id
    FROM tail_rows GROUP BY part, archive_key
  ), chunks AS (
    SELECT part, max(first_at) AS first_at, max(first_id) AS first_id, sum(n) AS n,
      json_group_object('a' || hex(archive_key), n) AS counts
    FROM distribution GROUP BY part
  )
  SELECT group_key, cell_key, json_group_object('c' || (slot + part),
      json_array(CASE WHEN part = 0 THEN lower_at ELSE first_at END,
                 CASE WHEN part = 0 THEN lower_id ELSE first_id END, n, json(counts)))
  FROM ready CROSS JOIN chunks
  WHERE (SELECT sum(n) FROM observed) =
          (SELECT sum(json_extract(value,'$[2]')) FROM json_each(cells_json))
    AND (SELECT count(*) FROM tail_rows) = json_extract(tail,'$[2]')
    AND NOT EXISTS (SELECT 1 FROM checks GROUP BY k HAVING sum(delta) <> 0 OR sum(last) <> 0 OR sum(stored) <> 0)
  GROUP BY group_key, cell_key
;
-- next statement
INSERT INTO archive_rank_boundaries(lower_at,lower_id,group_key,cell_key)
  SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),group_key,key
  FROM archive_rank_build, json_each(cells) WHERE key <> entry
;
-- next statement
UPDATE archive_rank_groups SET needs_work = 0,
    cells_json = json_patch(cells_json, (SELECT cells FROM archive_rank_build))
  WHERE group_key = (SELECT group_key FROM archive_rank_build)
;
-- next statement
UPDATE archive_rank_state SET revision = revision + 1
  WHERE id = 1 AND EXISTS (SELECT 1 FROM archive_rank_build)
;
-- next statement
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
  numbered AS (
    SELECT created_at, id, archive_key,
           row_number() OVER (ORDER BY created_at, id) - 1 AS pos
    FROM (WITH upper_edge AS MATERIALIZED (
         SELECT b.lower_at, b.lower_id FROM scope CROSS JOIN archive_rank_boundaries AS b
         WHERE (b.lower_at, b.lower_id) > (scope.lower_at, scope.lower_id)
           AND b.group_key <> ?1
         ORDER BY b.lower_at, b.lower_id LIMIT 1
       ), bounds AS MATERIALIZED (
         -- An open upper bound is one second after 9999-12-31T23:59:59Z.
         SELECT scope.lower_id, CASE WHEN scope.lower_at = '' THEN -62167219201
           WHEN substr(scope.lower_at,1,1) = 'U' THEN CAST(substr(scope.lower_at,2) AS INTEGER)
           ELSE unixepoch(scope.lower_at) END AS lower_s,
           CASE WHEN upper_edge.lower_at IS NULL THEN 253402300800
           WHEN substr(upper_edge.lower_at,1,1) = 'U' THEN CAST(substr(upper_edge.lower_at,2) AS INTEGER)
           ELSE unixepoch(upper_edge.lower_at) END AS upper_s,
           COALESCE(upper_edge.lower_id, 0) AS upper_id
         FROM scope LEFT JOIN upper_edge ON 1
       )
       SELECT p.created_at, p.id, p.archive_key FROM bounds CROSS JOIN archives a
       CROSS JOIN posts AS p INDEXED BY idx_posts_order_created_at
       WHERE p.archive_slot = a.archive_slot AND p.archive_key = a.archive_key AND p.status = 'active'
         AND p.order_s = bounds.lower_s AND p.order_id >= bounds.lower_id
         AND p.order_id < CASE WHEN bounds.lower_s = bounds.upper_s THEN bounds.upper_id ELSE 9007199254740992 END
       UNION ALL
       SELECT p.created_at, p.id, p.archive_key FROM bounds CROSS JOIN archives a
       CROSS JOIN posts AS p INDEXED BY idx_posts_order_created_at
       WHERE p.archive_slot = a.archive_slot AND p.archive_key = a.archive_key AND p.status = 'active'
         AND p.order_s > bounds.lower_s AND p.order_s < bounds.upper_s
       UNION ALL
       SELECT p.created_at, p.id, p.archive_key FROM bounds CROSS JOIN archives a
       CROSS JOIN posts AS p INDEXED BY idx_posts_order_created_at
       WHERE p.archive_slot = a.archive_slot AND p.archive_key = a.archive_key AND p.status = 'active' AND bounds.lower_s < bounds.upper_s
         AND p.order_s = bounds.upper_s AND p.order_id < bounds.upper_id
       LIMIT 8193)
  ),
  -- Keep the first key while counting each 16-row cell. Both fields
  -- come from the same position, even when several archives share a time.
  sliced AS MATERIALIZED (
    SELECT pos / 1024 AS part, (pos / 16) % 64 AS slot, archive_key, COUNT(*) AS n,
      MAX(CASE WHEN pos % 16 = 0 THEN created_at END) AS first_at,
      MAX(CASE WHEN pos % 16 = 0 THEN id END) AS first_id
    FROM numbered GROUP BY pos / 16, archive_key
  ),
  cell_stats AS (
    SELECT part, slot, MAX(first_at) AS created_at, MAX(first_id) AS id,
           SUM(n) AS n, json_group_object('a' || hex(archive_key), n) AS archives
    FROM sliced GROUP BY part, slot
  ),
  group_counts AS (
    SELECT part, json_group_object('a' || hex(archive_key), n) AS archives FROM (
      SELECT part, archive_key, SUM(n) AS n FROM sliced GROUP BY part, archive_key
    ) GROUP BY part
  ),
  cells AS (
    SELECT part, slot,
      CASE WHEN part = 0 AND slot = 0 THEN scope.lower_at ELSE created_at END AS lower_at,
      CASE WHEN part = 0 AND slot = 0 THEN scope.lower_id ELSE id END AS lower_id,
      n, archives
    FROM cell_stats CROSS JOIN scope
    UNION ALL
    SELECT 0, 0, lower_at, lower_id, 0, '{}' FROM scope WHERE NOT EXISTS (SELECT 1 FROM sliced)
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
SELECT mode, NOT EXISTS (SELECT 1 FROM archive_rank_groups WHERE group_key = ?1 AND needs_work = 1) AS repacked
      FROM archive_rank_state WHERE id = 1
;
