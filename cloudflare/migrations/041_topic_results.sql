-- New analyses share the stable archive, model and instruction strings.
-- Older results and normalized assignments remain in their existing tables.
CREATE TABLE IF NOT EXISTS community_topic_profiles (
  id INTEGER PRIMARY KEY,
  archive_key TEXT NOT NULL REFERENCES archives(archive_key),
  instruction_version TEXT NOT NULL CHECK(length(instruction_version) BETWEEN 1 AND 100),
  model_id TEXT NOT NULL CHECK(length(model_id) BETWEEN 1 AND 200),
  UNIQUE(archive_key,instruction_version,model_id)
);

CREATE TRIGGER IF NOT EXISTS community_topic_profiles_fixed
BEFORE UPDATE ON community_topic_profiles
BEGIN
  SELECT RAISE(ABORT,'immutable topic profile');
END;

CREATE TRIGGER IF NOT EXISTS community_topic_profiles_no_replace
BEFORE INSERT ON community_topic_profiles
WHEN EXISTS(SELECT 1 FROM community_topic_profiles p WHERE p.id=NEW.id
  AND (p.archive_key IS NOT NEW.archive_key OR p.instruction_version IS NOT NEW.instruction_version
    OR p.model_id IS NOT NEW.model_id))
BEGIN
  SELECT RAISE(ABORT,'conflicting topic profile');
END;

CREATE TABLE IF NOT EXISTS community_topic_results (
  post_id INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  profile_id INTEGER NOT NULL REFERENCES community_topic_profiles(id),
  input_hash BLOB NOT NULL CHECK(typeof(input_hash)='blob' AND length(input_hash)=32),
  analyzed_at INTEGER NOT NULL CHECK(typeof(analyzed_at)='integer'
    AND strftime('%Y-%m-%dT%H:%M:%SZ',analyzed_at,'unixepoch') IS NOT NULL),
  topic_1 INTEGER REFERENCES community_topics(id) ON DELETE SET NULL,
  topic_2 INTEGER REFERENCES community_topics(id) ON DELETE SET NULL,
  topic_3 INTEGER REFERENCES community_topics(id) ON DELETE SET NULL
    CHECK ((topic_1 IS NULL OR (topic_1 IS NOT topic_2 AND topic_1 IS NOT topic_3))
       AND (topic_2 IS NULL OR topic_2 IS NOT topic_3))
);

CREATE TRIGGER IF NOT EXISTS community_topic_results_guard
BEFORE INSERT ON community_topic_results
WHEN NOT EXISTS(SELECT 1 FROM posts p JOIN community_topic_profiles c ON c.archive_key=p.archive_key
      WHERE p.id=NEW.post_id AND c.id=NEW.profile_id)
   OR EXISTS(SELECT 1 FROM community_post_topic_analyses WHERE post_id=NEW.post_id)
BEGIN
  SELECT RAISE(ABORT,'conflicting topic result');
END;

CREATE TRIGGER IF NOT EXISTS community_topic_legacy_guard
BEFORE INSERT ON community_post_topic_analyses
WHEN EXISTS(SELECT 1 FROM community_topic_results WHERE post_id=NEW.post_id)
BEGIN
  SELECT RAISE(ABORT,'post has compact topic result');
END;

-- Normalized reads for audits and recovery. The hot window joins by post_id
-- directly instead of materializing this view.
DROP VIEW IF EXISTS community_topic_assignments;
CREATE VIEW IF NOT EXISTS community_topic_assignments AS
  SELECT post_id,topic_id,topic_rank,assigned_at FROM community_post_topics
  UNION ALL SELECT post_id,topic_1,1,analyzed_at FROM community_post_topic_analyses WHERE topic_1 IS NOT NULL
  UNION ALL SELECT post_id,topic_2,2,analyzed_at FROM community_post_topic_analyses WHERE topic_2 IS NOT NULL
  UNION ALL SELECT post_id,topic_3,3,analyzed_at FROM community_post_topic_analyses WHERE topic_3 IS NOT NULL
  UNION ALL SELECT r.post_id,t.value,t.key+1,strftime('%Y-%m-%dT%H:%M:%SZ',r.analyzed_at,'unixepoch')
    FROM community_topic_results r CROSS JOIN json_each(json_array(r.topic_1,r.topic_2,r.topic_3)) t
    WHERE t.value IS NOT NULL;
