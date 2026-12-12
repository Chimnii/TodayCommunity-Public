-- Apply once, before publishing the dual reader and then the new writer.
-- No old post, assignment, analysis or timestamp is updated.
ALTER TABLE community_post_topic_analyses ADD COLUMN topic_1 INTEGER REFERENCES community_topics(id) ON DELETE SET NULL;
ALTER TABLE community_post_topic_analyses ADD COLUMN topic_2 INTEGER REFERENCES community_topics(id) ON DELETE SET NULL;
ALTER TABLE community_post_topic_analyses ADD COLUMN topic_3 INTEGER REFERENCES community_topics(id) ON DELETE SET NULL
    CHECK ((topic_1 IS NULL OR (topic_1 IS NOT topic_2 AND topic_1 IS NOT topic_3))
       AND (topic_2 IS NULL OR topic_2 IS NOT topic_3));

-- Normalized reads for audits and recovery. The hot window joins by post_id
-- directly instead of materializing this view.
CREATE VIEW IF NOT EXISTS community_topic_assignments AS
  SELECT post_id,topic_id,topic_rank,assigned_at FROM community_post_topics
  UNION ALL SELECT post_id,topic_1,1,analyzed_at FROM community_post_topic_analyses WHERE topic_1 IS NOT NULL
  UNION ALL SELECT post_id,topic_2,2,analyzed_at FROM community_post_topic_analyses WHERE topic_2 IS NOT NULL
  UNION ALL SELECT post_id,topic_3,3,analyzed_at FROM community_post_topic_analyses WHERE topic_3 IS NOT NULL;

-- Snapshots and incremental analysis both use the post_id primary key.
DROP INDEX IF EXISTS idx_community_topic_analyses_archive_time;
