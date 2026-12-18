-- Final statements only of the transaction in game_news.decision_upgrade.
-- The original table name still returns every decision in the original order
-- of columns. Existing candidate, feedback and visibility FKs use the hot table.
SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM sqlite_schema WHERE name='game_news_evaluations' AND type='table'
) THEN 1 ELSE json('use the guarded decision upgrade first') END;

CREATE VIEW IF NOT EXISTS game_news_evaluations AS
  SELECT * FROM game_news_decision_ledger;

CREATE TRIGGER IF NOT EXISTS game_news_decision_archive_no_insert
BEFORE INSERT ON game_news_decision_archive
BEGIN
  SELECT RAISE(ABORT,'game_news_decision_archive is sealed');
END;

CREATE TRIGGER IF NOT EXISTS game_news_decisions_no_replace
BEFORE INSERT ON game_news_decisions
WHEN (NEW.id<>-1 AND (NEW.id <= coalesce((SELECT max(last_id) FROM game_news_decision_archive),0)
     OR EXISTS(SELECT 1 FROM game_news_decisions WHERE id=NEW.id)))
  OR EXISTS(SELECT 1 FROM game_news_decisions
            WHERE candidate_id=NEW.candidate_id AND run_id=NEW.run_id)
  OR EXISTS(SELECT 1 FROM game_news_decision_archive a CROSS JOIN json_each(a.records) j
            WHERE a.run_id=NEW.run_id AND json_extract(j.value,'$[1]')=NEW.candidate_id)
BEGIN
  SELECT RAISE(ABORT,'conflicting game news evaluation');
END;
