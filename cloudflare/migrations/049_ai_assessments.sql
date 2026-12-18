-- Existing databases use the guarded, atomic ai_practice.assessment_upgrade
-- switch. The compatibility view and writer must appear together.
CREATE TABLE IF NOT EXISTS ai_practice_evaluation_profiles (
 id INTEGER PRIMARY KEY CHECK(id>0),
 collection_model TEXT NOT NULL,
 filter_model TEXT NOT NULL,
 instruction_version TEXT NOT NULL,
 policy_revision INTEGER NOT NULL,
 policy_hash TEXT NOT NULL,
 UNIQUE(collection_model,filter_model,instruction_version,policy_revision,policy_hash)
);

CREATE TRIGGER IF NOT EXISTS ai_evaluation_profile_no_update
BEFORE UPDATE ON ai_practice_evaluation_profiles
BEGIN
 SELECT RAISE(ABORT,'immutable AI evaluation profile');
END;
CREATE TRIGGER IF NOT EXISTS ai_evaluation_profile_no_delete
BEFORE DELETE ON ai_practice_evaluation_profiles
BEGIN
 SELECT RAISE(ABORT,'immutable AI evaluation profile');
END;
CREATE TRIGGER IF NOT EXISTS ai_evaluation_profile_no_replace
BEFORE INSERT ON ai_practice_evaluation_profiles
WHEN EXISTS(SELECT 1 FROM ai_practice_evaluation_profiles
            WHERE id=NEW.id OR (collection_model=NEW.collection_model AND filter_model=NEW.filter_model
             AND instruction_version=NEW.instruction_version AND policy_revision=NEW.policy_revision
             AND policy_hash=NEW.policy_hash))
BEGIN
 SELECT RAISE(ABORT,'immutable AI evaluation profile');
END;

CREATE TABLE IF NOT EXISTS ai_practice_assessments (
 id INTEGER PRIMARY KEY AUTOINCREMENT CHECK(id>0),
 item_id TEXT NOT NULL REFERENCES ai_practice_candidates(item_id),
 run_id TEXT NOT NULL,
 fingerprint BLOB NOT NULL CHECK(typeof(fingerprint)='text' OR
   (typeof(fingerprint)='blob' AND length(fingerprint)=32)),
 decision TEXT NOT NULL CHECK(decision IN ('include', 'exclude', 'review')),
 reason TEXT NOT NULL,
 evidence_quote TEXT NOT NULL,
 profile_id INTEGER NOT NULL REFERENCES ai_practice_evaluation_profiles(id),
 assessed BLOB NOT NULL CHECK(typeof(assessed)='text' OR
   (typeof(assessed)='integer' AND strftime('%Y-%m-%dT%H:%M:%SZ',assessed,'unixepoch') IS NOT NULL)),
 duplicate_of TEXT,
 validity_json TEXT CHECK(validity_json IS NULL OR json_valid(validity_json)),
 validity_checked_at TEXT,
 validity_expires_at TEXT,
 validity_version TEXT,
 UNIQUE(item_id,run_id)
);

-- Keep the logical column names and the original migration order. Mixed
-- precision and non-digest values have a lossless text representation.
CREATE VIEW IF NOT EXISTS ai_practice_evaluations AS
 SELECT a.id,a.item_id,a.run_id,
   CASE WHEN typeof(a.fingerprint)='blob' THEN lower(hex(a.fingerprint))
        ELSE a.fingerprint END AS content_hash,
   a.decision,a.reason,a.evidence_quote,p.collection_model,p.filter_model,p.instruction_version,
   CASE WHEN typeof(a.assessed)='integer' THEN strftime('%Y-%m-%dT%H:%M:%SZ',a.assessed,'unixepoch')
        ELSE a.assessed END AS evaluated_at,
   p.policy_revision,p.policy_hash,a.duplicate_of,a.validity_json,a.validity_checked_at,
   a.validity_expires_at,a.validity_version
 FROM ai_practice_assessments a CROSS JOIN ai_practice_evaluation_profiles p ON p.id=a.profile_id;

CREATE TRIGGER IF NOT EXISTS ai_evaluation_append
INSTEAD OF INSERT ON ai_practice_evaluations
BEGIN
 INSERT INTO ai_practice_evaluation_profiles
   (collection_model,filter_model,instruction_version,policy_revision,policy_hash)
 SELECT NEW.collection_model,NEW.filter_model,NEW.instruction_version,coalesce(NEW.policy_revision,0),
        coalesce(NEW.policy_hash,'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
 WHERE NOT EXISTS(SELECT 1 FROM ai_practice_evaluation_profiles
   WHERE collection_model=NEW.collection_model AND filter_model=NEW.filter_model
     AND instruction_version=NEW.instruction_version AND policy_revision=coalesce(NEW.policy_revision,0)
     AND policy_hash=coalesce(NEW.policy_hash,'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'));
 INSERT INTO ai_practice_assessments
   (id,item_id,run_id,fingerprint,decision,reason,evidence_quote,profile_id,assessed,duplicate_of,
    validity_json,validity_checked_at,validity_expires_at,validity_version)
 VALUES(NEW.id,NEW.item_id,NEW.run_id,
   CASE WHEN length(NEW.content_hash)=64 AND NEW.content_hash=lower(hex(unhex(NEW.content_hash)))
        THEN unhex(NEW.content_hash) ELSE NEW.content_hash END,
   NEW.decision,NEW.reason,NEW.evidence_quote,
   (SELECT id FROM ai_practice_evaluation_profiles
     WHERE collection_model=NEW.collection_model AND filter_model=NEW.filter_model
       AND instruction_version=NEW.instruction_version AND policy_revision=coalesce(NEW.policy_revision,0)
       AND policy_hash=coalesce(NEW.policy_hash,'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')),
   CASE WHEN NEW.evaluated_at=strftime('%Y-%m-%dT%H:%M:%SZ',unixepoch(NEW.evaluated_at),'unixepoch')
        THEN unixepoch(NEW.evaluated_at) ELSE NEW.evaluated_at END,
   NEW.duplicate_of,NEW.validity_json,NEW.validity_checked_at,NEW.validity_expires_at,NEW.validity_version);
END;
