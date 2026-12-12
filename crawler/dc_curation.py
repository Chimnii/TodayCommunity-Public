"""Stage unseen DC posts while continuing normal updates of published posts."""
import json

CURATED_SOURCES = ("dcinside-singularity", "dcinside-ai-utilize")


def stage_observations(client, target, posts, checked_at):
    """Return existing posts; enqueue new posts once and promote newly qualifying titles."""
    existing = []
    for offset in range(0, len(posts), 80):
        chunk = posts[offset:offset + 80]
        ids = [str(post["external_post_id"]) for post in chunk]
        placeholders = ",".join("?" for _ in ids)
        rows = client.query(
            f"SELECT external_post_id FROM posts WHERE source_key=? AND external_post_id IN ({placeholders})",
            [target.key, *ids],
        )
        published = {row["external_post_id"] for row in rows}
        incoming = []
        for post in chunk:
            if str(post["external_post_id"]) in published:
                existing.append(post)
            else:
                incoming.append(post)
        if incoming:
            client.query("""
                INSERT INTO dc_curation_queue(source_key,external_post_id,stage,payload,available_at)
                SELECT ?, value->>'external_post_id',
                       CASE WHEN value->>'qualifies_by'='none' THEN 'title' ELSE 'body' END,
                       value, ? FROM json_each(?) AS j
                WHERE value->>'qualifies_by'!='none' OR NOT EXISTS (
                    SELECT 1 FROM dc_title_receipts r WHERE r.source_key=?1
                    AND r.block_id=CAST(j.value->>'external_post_id' AS INTEGER)/256
                    AND json_type(r.decisions,'$."' || (CAST(j.value->>'external_post_id' AS INTEGER)%256) || '"') IS NOT NULL
                )
                ON CONFLICT(source_key,external_post_id) DO UPDATE
                SET stage='body', payload=excluded.payload, available_at=excluded.available_at, attempts=0
                WHERE excluded.stage='body' AND dc_curation_queue.stage IN ('title','selected','skipped')
            """, [target.key, checked_at, json.dumps(incoming, ensure_ascii=False, separators=(",", ":"))])
    return existing
