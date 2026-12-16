-- The (candidate_id, run_id) unique index serves the one-pass guard and
-- retries. Only a missing current reference after an interrupted write needs
-- the per-candidate timestamp sort. Preserve all decisions and references.
DROP INDEX IF EXISTS idx_game_news_evaluations_candidate_time;
