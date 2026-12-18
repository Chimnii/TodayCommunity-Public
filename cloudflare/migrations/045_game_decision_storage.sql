-- Additive preparation only. Existing installations then use the guarded
-- game_news.decision_upgrade batches. Never drop the old ledger by itself.
CREATE TABLE IF NOT EXISTS game_news_evaluation_profiles (
  id INTEGER PRIMARY KEY CHECK(id>0),
  model_id TEXT NOT NULL CHECK(length(model_id) BETWEEN 1 AND 200),
  instruction_version TEXT NOT NULL CHECK(length(instruction_version) BETWEEN 1 AND 100),
  instruction_hash BLOB NOT NULL CHECK(typeof(instruction_hash)='blob' AND length(instruction_hash)=32),
  preferences_hash BLOB NOT NULL CHECK(typeof(preferences_hash)='blob' AND length(preferences_hash)=32),
  feedback_through_id INTEGER NOT NULL CHECK(feedback_through_id>=0),
  visibility_through_id INTEGER NOT NULL CHECK(visibility_through_id>=0),
  manual_rules_through_id INTEGER NOT NULL CHECK(manual_rules_through_id>=0),
  UNIQUE(model_id,instruction_version,instruction_hash,preferences_hash,
         feedback_through_id,visibility_through_id,manual_rules_through_id)
);

CREATE TABLE IF NOT EXISTS game_news_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT CHECK(id>0),
  candidate_id INTEGER NOT NULL REFERENCES game_news_candidates(id),
  run_id TEXT NOT NULL CHECK(length(run_id) BETWEEN 1 AND 128),
  decision TEXT NOT NULL CHECK(decision IN ('include','exclude','review')),
  score INTEGER NOT NULL CHECK(score BETWEEN 0 AND 100),
  reason_code TEXT NOT NULL CHECK(length(reason_code) BETWEEN 1 AND 100),
  reason_summary TEXT NOT NULL CHECK(length(reason_summary) BETWEEN 1 AND 1000),
  profile_id INTEGER NOT NULL REFERENCES game_news_evaluation_profiles(id),
  evaluated_s INTEGER NOT NULL CHECK(typeof(evaluated_s)='integer'
    AND strftime('%Y-%m-%dT%H:%M:%SZ',evaluated_s,'unixepoch') IS NOT NULL),
  UNIQUE(candidate_id,run_id)
);

-- Only superseded evaluations without a live reference. The transfer seals
-- this table against further inserts. Each record keeps its exact id and text.
CREATE TABLE IF NOT EXISTS game_news_decision_archive (
  last_id INTEGER PRIMARY KEY CHECK(last_id>0),
  run_id TEXT NOT NULL CHECK(length(run_id) BETWEEN 1 AND 128),
  profile_id INTEGER NOT NULL REFERENCES game_news_evaluation_profiles(id),
  evaluated_s INTEGER NOT NULL CHECK(typeof(evaluated_s)='integer'
    AND strftime('%Y-%m-%dT%H:%M:%SZ',evaluated_s,'unixepoch') IS NOT NULL),
  records TEXT NOT NULL CHECK(json_valid(records) AND json_type(records)='array'
    AND json_array_length(records)>0),
  UNIQUE(run_id,profile_id,evaluated_s)
);

CREATE TRIGGER IF NOT EXISTS game_news_evaluation_profiles_no_update
BEFORE UPDATE ON game_news_evaluation_profiles
BEGIN
  SELECT RAISE(ABORT,'game_news_evaluation_profiles is append-only');
END;

CREATE TRIGGER IF NOT EXISTS game_news_evaluation_profiles_no_delete
BEFORE DELETE ON game_news_evaluation_profiles
BEGIN
  SELECT RAISE(ABORT,'game_news_evaluation_profiles is append-only');
END;

CREATE TRIGGER IF NOT EXISTS game_news_evaluation_profiles_no_replace
BEFORE INSERT ON game_news_evaluation_profiles
WHEN NEW.id<>-1 AND EXISTS(SELECT 1 FROM game_news_evaluation_profiles WHERE id=NEW.id)
BEGIN
  SELECT RAISE(ABORT,'conflicting game news profile');
END;

CREATE TRIGGER IF NOT EXISTS game_news_decisions_no_update
BEFORE UPDATE ON game_news_decisions
BEGIN
  SELECT RAISE(ABORT,'game_news_decisions is append-only');
END;

CREATE TRIGGER IF NOT EXISTS game_news_decisions_no_delete
BEFORE DELETE ON game_news_decisions
BEGIN
  SELECT RAISE(ABORT,'game_news_decisions is append-only');
END;

CREATE TRIGGER IF NOT EXISTS game_news_decision_archive_no_update
BEFORE UPDATE ON game_news_decision_archive
BEGIN
  SELECT RAISE(ABORT,'game_news_decision_archive is append-only');
END;

CREATE TRIGGER IF NOT EXISTS game_news_decision_archive_no_delete
BEFORE DELETE ON game_news_decision_archive
BEGIN
  SELECT RAISE(ABORT,'game_news_decision_archive is append-only');
END;

-- Read-only audit and retry lookup. Normal collection and publication address
-- the indexed current decisions directly and never expand historical runs.
CREATE VIEW IF NOT EXISTS game_news_decision_ledger AS
  SELECT d.id,d.candidate_id,d.run_id,d.decision,d.score,d.reason_code,d.reason_summary,
         p.model_id,p.instruction_version,lower(hex(p.instruction_hash)) AS instruction_hash,
         lower(hex(p.preferences_hash)) AS preferences_hash,p.feedback_through_id,
         strftime('%Y-%m-%dT%H:%M:%SZ',d.evaluated_s,'unixepoch') AS evaluated_at,
         p.visibility_through_id,p.manual_rules_through_id
  FROM game_news_decisions d JOIN game_news_evaluation_profiles p ON p.id=d.profile_id
  UNION ALL
  SELECT json_extract(j.value,'$[0]'),json_extract(j.value,'$[1]'),a.run_id,
         json_extract(j.value,'$[2]'),json_extract(j.value,'$[3]'),
         json_extract(j.value,'$[4]'),json_extract(j.value,'$[5]'),
         p.model_id,p.instruction_version,lower(hex(p.instruction_hash)),
         lower(hex(p.preferences_hash)),p.feedback_through_id,
         strftime('%Y-%m-%dT%H:%M:%SZ',a.evaluated_s,'unixepoch'),
         p.visibility_through_id,p.manual_rules_through_id
  FROM game_news_decision_archive a JOIN game_news_evaluation_profiles p ON p.id=a.profile_id
  CROSS JOIN json_each(a.records) j;
