-- Stage one. Install once, in one batch, with the three old indexes intact.
-- BLOB affinity preserves text for unknown keys, including numeric-looking names.
-- The ordinals must be identical on both tables. The id alias lets SQLite
-- seek past a large tie instead of reading from the first matching second.
ALTER TABLE archives ADD COLUMN archive_slot BLOB GENERATED ALWAYS AS (
    CASE archive_key
      WHEN 'dcinside-singularity' THEN 0
      WHEN 'dcinside-agent-stack' THEN 1
      WHEN 'game-news' THEN 2
      WHEN 'dcinside-zeus-pride' THEN 3
      WHEN 'ai-practice' THEN 4
      WHEN 'fmkorea-munich' THEN 5
      ELSE archive_key END
  ) VIRTUAL;

ALTER TABLE posts ADD COLUMN archive_slot BLOB GENERATED ALWAYS AS (
    CASE archive_key
      WHEN 'dcinside-singularity' THEN 0
      WHEN 'dcinside-agent-stack' THEN 1
      WHEN 'game-news' THEN 2
      WHEN 'dcinside-zeus-pride' THEN 3
      WHEN 'ai-practice' THEN 4
      WHEN 'fmkorea-munich' THEN 5
      ELSE archive_key END
  ) VIRTUAL;

ALTER TABLE posts ADD COLUMN order_s INTEGER GENERATED ALWAYS AS (
    CASE WHEN substr(created_at,1,1)='U' THEN CAST(substr(created_at,2) AS INTEGER)
      ELSE unixepoch(created_at) END
  ) VIRTUAL;

ALTER TABLE posts ADD COLUMN order_id INTEGER GENERATED ALWAYS AS (id) VIRTUAL;

CREATE INDEX idx_posts_order_created_at
  ON posts (archive_slot, order_s DESC, order_id DESC)
  WHERE status = 'active';
