-- Read support is deployed before the first compact community insert.
-- No default or constraint scan. Existing rows keep their UTC strings.
ALTER TABLE posts ADD COLUMN first_seen_s INTEGER;
