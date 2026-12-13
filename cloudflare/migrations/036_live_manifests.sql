-- Paused manifests keep their registration offsets. Only the small live
-- queue belongs in the hourly lookup, including the source's oldest tail.
CREATE INDEX IF NOT EXISTS idx_ai_live_manifests
 ON ai_practice_discovery_manifests(status, lane, source_key, discovered_at, manifest_id)
 WHERE status='pending' AND manifest_id GLOB 'live:*';
