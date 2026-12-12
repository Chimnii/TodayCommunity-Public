-- Immutable, content-addressed provenance shared by new automatic decisions.
-- Only the private collector encodes/decodes these records.
CREATE TABLE IF NOT EXISTS ai_practice_evidence_packs (
  pack_hash TEXT PRIMARY KEY NOT NULL CHECK(length(pack_hash)=64 AND pack_hash NOT GLOB '*[^0-9a-f]*'),
  payload TEXT NOT NULL CHECK(json_valid(payload))
);

CREATE TRIGGER IF NOT EXISTS ai_evidence_pack_insert
BEFORE INSERT ON ai_practice_evidence_packs
WHEN EXISTS (SELECT 1 FROM ai_practice_evidence_packs WHERE pack_hash=NEW.pack_hash AND payload<>NEW.payload)
BEGIN
  SELECT RAISE(ABORT,'conflicting evidence pack');
END;

CREATE TRIGGER IF NOT EXISTS ai_evidence_pack_update
BEFORE UPDATE ON ai_practice_evidence_packs
BEGIN
  SELECT RAISE(ABORT,'immutable evidence pack');
END;

CREATE TRIGGER IF NOT EXISTS ai_evidence_pack_delete
BEFORE DELETE ON ai_practice_evidence_packs
BEGIN
  SELECT RAISE(ABORT,'immutable evidence pack');
END;
