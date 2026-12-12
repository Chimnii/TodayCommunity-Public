-- Added-order navigation. At most 256 positive IDs per group. Public
-- visibility, status and membership are checked from the live rows.
CREATE TABLE IF NOT EXISTS archive_arrival_groups (
  archive_key TEXT NOT NULL,
  bucket INTEGER NOT NULL,
  ids TEXT NOT NULL CHECK(json_valid(ids) AND json_type(ids)='object'),
  PRIMARY KEY (archive_key,bucket)
) WITHOUT ROWID;

INSERT INTO archive_arrival_groups(archive_key,bucket,ids)
  SELECT archive_key,id/256,json_group_object(id%256,id) FROM posts GROUP BY archive_key,id/256
  ON CONFLICT(archive_key,bucket) DO NOTHING;

CREATE TRIGGER IF NOT EXISTS archive_arrival_insert AFTER INSERT ON posts
BEGIN
  INSERT INTO archive_arrival_groups(archive_key,bucket,ids)
    VALUES(NEW.archive_key,NEW.id/256,json_object(CAST(NEW.id%256 AS TEXT),NEW.id))
    ON CONFLICT(archive_key,bucket) DO UPDATE
      SET ids=json_set(ids,'$."' || (NEW.id%256) || '"',NEW.id);
END;

CREATE TRIGGER IF NOT EXISTS archive_arrival_delete AFTER DELETE ON posts
BEGIN
  UPDATE archive_arrival_groups SET ids=json_remove(ids,'$."' || (OLD.id%256) || '"')
    WHERE archive_key=OLD.archive_key AND bucket=OLD.id/256;
  DELETE FROM archive_arrival_groups WHERE archive_key=OLD.archive_key AND bucket=OLD.id/256 AND ids='{}';
END;

CREATE TRIGGER IF NOT EXISTS archive_arrival_move AFTER UPDATE OF id,archive_key ON posts
WHEN OLD.id<>NEW.id OR OLD.archive_key<>NEW.archive_key
BEGIN
  UPDATE archive_arrival_groups SET ids=json_remove(ids,'$."' || (OLD.id%256) || '"')
    WHERE archive_key=OLD.archive_key AND bucket=OLD.id/256;
  DELETE FROM archive_arrival_groups WHERE archive_key=OLD.archive_key AND bucket=OLD.id/256 AND ids='{}';
  INSERT INTO archive_arrival_groups(archive_key,bucket,ids)
    VALUES(NEW.archive_key,NEW.id/256,json_object(CAST(NEW.id%256 AS TEXT),NEW.id))
    ON CONFLICT(archive_key,bucket) DO UPDATE
      SET ids=json_set(ids,'$."' || (NEW.id%256) || '"',NEW.id);
END;
