"""Stage unseen DC posts while continuing normal updates of published posts."""
import json

CURATED_SOURCES = ("dcinside-singularity", "dcinside-ai-utilize")


def pending_titles(client, source, now, limit):
    # Mixed generations use exactly the original queue ordering. Carrying the
    # timestamp per item also keeps later arrivals in a block behind older work.
    return client.query("""SELECT external_post_id,payload,attempts FROM (
        SELECT external_post_id,payload,attempts,available_at FROM dc_curation_queue
          WHERE source_key=?1 AND stage='title' AND payload IS NOT NULL AND available_at<=?2
        UNION ALL
        SELECT j.key,json_extract(j.value,'$[1]'),0,json_extract(j.value,'$[0]')
        FROM dc_pending_titles b CROSS JOIN json_each(b.entries) j
        WHERE b.source_key=?1 AND json_extract(j.value,'$[0]')<=?2
    ) ORDER BY available_at,external_post_id LIMIT ?3""", [source, now, limit])


def _groupable(post):
    key = str(post["external_post_id"])
    return (post["qualifies_by"] == "none" and key.isascii() and key.isdecimal()
            and len(key) <= 19 and 0 < int(key) < 2**63 and key == str(int(key))
            and len(json.dumps(post, ensure_ascii=False).encode()) <= 4096)


_STAGE_TITLES = """
    INSERT INTO dc_pending_titles(source_key,block_id,entries)
    SELECT ?1,CAST(b.key AS INTEGER),
           json_group_object(j.value->>'external_post_id',json_array(?2,j.value))
    FROM json_each(?3) b
    LEFT JOIN dc_title_receipts r ON r.source_key=?1 AND r.block_id=CAST(b.key AS INTEGER)
    LEFT JOIN dc_pending_titles p ON p.source_key=?1 AND p.block_id=CAST(b.key AS INTEGER)
    CROSS JOIN json_each(b.value) j
    WHERE json_type(r.decisions,'$."' || (CAST(j.value->>'external_post_id' AS INTEGER)%256) || '"') IS NULL
      AND json_type(p.entries,'$."' || (j.value->>'external_post_id') || '"') IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM dc_curation_queue q WHERE q.source_key=?1
          AND q.external_post_id=j.value->>'external_post_id'
    ) GROUP BY CAST(b.key AS INTEGER)
    ON CONFLICT(source_key,block_id) DO UPDATE SET
      entries=json_patch(dc_pending_titles.entries,excluded.entries)
"""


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
        incoming, titles = [], {}
        for post in chunk:
            if str(post["external_post_id"]) in published:
                existing.append(post)
            elif _groupable(post):
                titles.setdefault(str(post["external_post_id"]), post)
            else:
                incoming.append(post)
        statements = []
        if incoming:
            statements.append(("""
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
            """, [target.key, checked_at, json.dumps(incoming, ensure_ascii=False, separators=(",", ":"))]))
        if titles:
            # Read each pending/decision block once, then check all incoming
            # IDs against the same snapshot inside the INSERT. A concurrent
            # promotion still wins and can never be returned to title review.
            groups = {}
            for key, post in titles.items():
                groups.setdefault(int(key) // 256, []).append(post)
            statements.append((_STAGE_TITLES, [target.key, checked_at,
                json.dumps(groups, ensure_ascii=False, separators=(",", ":"))]))
        if len(statements) > 1 and hasattr(client, "batch"):
            client.batch(statements)
        else:
            for statement in statements:
                client.query(*statement)
    return existing
