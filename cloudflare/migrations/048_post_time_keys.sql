-- Install only after both fleets understand compact keys. Execute in one batch.
-- Do not silently accept old writers or move the cutover after installation.
SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM posts NOT INDEXED WHERE NOT (
    (created_at < '2026-12-18T06:00:00Z' AND length(created_at)=20
      AND created_at IS strftime('%Y-%m-%dT%H:%M:%SZ',created_at))
    OR (length(created_at)=13 AND created_at BETWEEN 'U001797573600' AND 'U253402300799'
      AND created_at IS printf('U%012d',CAST(substr(created_at,2) AS INTEGER)))
  )
) THEN 1 ELSE json('conflicting post timestamp') END;

CREATE TRIGGER IF NOT EXISTS posts_time_insert
BEFORE INSERT ON posts
WHEN NOT (
  (NEW.created_at < '2026-12-18T06:00:00Z' AND length(NEW.created_at)=20
    AND NEW.created_at IS strftime('%Y-%m-%dT%H:%M:%SZ',NEW.created_at))
  OR (length(NEW.created_at)=13 AND NEW.created_at BETWEEN 'U001797573600' AND 'U253402300799'
    AND NEW.created_at IS printf('U%012d',CAST(substr(NEW.created_at,2) AS INTEGER)))
)
BEGIN
  SELECT RAISE(ABORT,'Invalid posts.created_at sort key');
END;

CREATE TRIGGER IF NOT EXISTS posts_time_update
BEFORE UPDATE OF created_at ON posts
WHEN NOT (
  (NEW.created_at < '2026-12-18T06:00:00Z' AND length(NEW.created_at)=20
    AND NEW.created_at IS strftime('%Y-%m-%dT%H:%M:%SZ',NEW.created_at))
  OR (length(NEW.created_at)=13 AND NEW.created_at BETWEEN 'U001797573600' AND 'U253402300799'
    AND NEW.created_at IS printf('U%012d',CAST(substr(NEW.created_at,2) AS INTEGER)))
)
BEGIN
  SELECT RAISE(ABORT,'Invalid posts.created_at sort key');
END;
