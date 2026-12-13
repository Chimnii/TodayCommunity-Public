-- Automatic selection seeks idx_ai_queue_pick. The only status-first
-- acquisition lookup reports failed or incomplete attempts. Install its
-- replacement before retiring the full queue index.
CREATE INDEX IF NOT EXISTS idx_ai_acquisition_failures
 ON ai_practice_queue(status,source_key)
 WHERE status IN ('retry','blocked','oversized');
DROP INDEX IF EXISTS idx_ai_practice_queue_ready;
