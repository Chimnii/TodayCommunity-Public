-- Add to 046 or newer, before enabling compact private candidates.
-- No historical candidate or public post is rewritten.
ALTER TABLE game_news_candidates ADD COLUMN brief_post_id INTEGER REFERENCES posts(id)
  CHECK (brief_post_id IS NULL OR
         (typeof(brief_post_id)='integer' AND brief_post_id>0 AND title='=' AND length(summary)=43));

CREATE INDEX IF NOT EXISTS idx_game_news_shared_brief
  ON game_news_candidates(brief_post_id) WHERE brief_post_id IS NOT NULL;

-- Keep a local copy on an explicit correction or when moving a rated
-- article. Routine feedback reads then do not depend on the archive.
CREATE TRIGGER IF NOT EXISTS game_news_detach_brief
BEFORE UPDATE OF title,summary,post_url,source_key,archive_key,canonical_post_key,external_post_id ON posts
WHEN OLD.archive_key='game-news'
  AND OLD.post_url NOT GLOB 'd1p[12]:*'
  AND (NEW.title IS NOT OLD.title OR NEW.summary IS NOT OLD.summary OR NEW.post_url IS NOT OLD.post_url
    OR NEW.source_key IS NOT OLD.source_key OR NEW.archive_key IS NOT OLD.archive_key
    OR NEW.canonical_post_key IS NOT OLD.canonical_post_key OR NEW.external_post_id IS NOT OLD.external_post_id)
BEGIN
  UPDATE game_news_candidates SET title=OLD.title,summary=OLD.summary,brief_post_id=NULL
  WHERE brief_post_id=OLD.id AND (NEW.post_url NOT GLOB 'd1p[12]:*'
    OR EXISTS(SELECT 1 FROM game_news_feedback WHERE candidate_id=game_news_candidates.id)
    OR EXISTS(SELECT 1 FROM game_news_visibility_events WHERE candidate_id=game_news_candidates.id));
END;
