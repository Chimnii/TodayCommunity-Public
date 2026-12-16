"""Stage unseen DC posts while continuing normal updates of published posts."""
import json
import re

CURATED_SOURCES = ("dcinside-singularity", "dcinside-ai-utilize")


def title_receipt_times(raw):
    """Return the original slot -> Unix seconds mapping for one 256-ID block.

    Legacy keys are decimal slots. New entries group slots by the exact
    second of the decision, e.g. {"t1797110000":"~00~0f~ff"}. The delimiter
    and two fixed hex digits make membership unambiguous within a block.
    """
    slots = {}
    for key, value in json.loads(raw).items():
        if not key.startswith("t"):
            slots[key] = value
            continue
        if (not re.fullmatch(r"t[0-9]+", key) or not isinstance(value, str)
                or not re.fullmatch(r"(?:~[0-9a-f]{2})+", value)):
            raise ValueError("Invalid grouped DC title decision")
        stamp = int(key[1:])
        for token in value.split("~")[1:]:
            slots[str(int(token, 16))] = stamp
    return slots


# Both insert paths must recheck the same decision inside the statement.
# This is only for the title stage. Newly qualified posts always advance.
_RECEIVED = """(
    json_type(r.decisions,'$."' || (CAST(j.value->>'external_post_id' AS INTEGER)%256) || '"') IS NOT NULL
    OR instr(coalesce(r.decisions,''),printf('~%02x',CAST(j.value->>'external_post_id' AS INTEGER)%256))>0
)"""

# An archived (including hidden) post is the durable publication record. The
# preflight may have run just before the curator committed that post and
# drained the approved entry, so check the unique key again inside each write.
_UNPUBLISHED = """NOT EXISTS (
    SELECT 1 FROM posts p WHERE p.source_key=?1
      AND p.external_post_id=j.value->>'external_post_id'
)"""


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


_STAGE_TITLES = f"""
    INSERT INTO dc_pending_titles(source_key,block_id,entries)
    SELECT ?1,CAST(b.key AS INTEGER),
           json_group_object(j.value->>'external_post_id',json_array(?2,j.value))
    FROM json_each(?3) b
    LEFT JOIN dc_title_receipts r ON r.source_key=?1 AND r.block_id=CAST(b.key AS INTEGER)
    LEFT JOIN dc_pending_titles p ON p.source_key=?1 AND p.block_id=CAST(b.key AS INTEGER)
    CROSS JOIN json_each(b.value) j
    WHERE NOT {_RECEIVED}
      AND json_type(p.entries,'$."' || (j.value->>'external_post_id') || '"') IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM dc_curation_queue q WHERE q.source_key=?1
          AND q.external_post_id=j.value->>'external_post_id'
      )
      AND {_UNPUBLISHED}
    GROUP BY CAST(b.key AS INTEGER)
    ON CONFLICT(source_key,block_id) DO UPDATE SET
      entries=json_patch(dc_pending_titles.entries,excluded.entries)
"""


def _prior_observations(client, source, ids):
    """Read dense DC pages by the existing (source, external ID) index.

    IDs are stored as text. Equal-width positive decimal strings have the
    same lexical and numeric order. Cap the range in case longer IDs,
    unexpected text, or historical data also fall inside those boundaries.
    """
    low, high = min(ids), max(ids)
    receipts = {}
    if (len(ids) >= 8 and len(low) <= 19 and not low.startswith("0")
            and all(len(key) == len(low) and key.isascii() and key.isdecimal() for key in ids)
            and int(high) < 2**63 and int(high) - int(low) < 3 * len(ids)):
        rows = client.query("""
            SELECT external_post_id, NULL AS block_id, NULL AS decisions FROM (
                SELECT external_post_id FROM posts
                WHERE source_key=?1 AND external_post_id BETWEEN ?2 AND ?3
                LIMIT ?4
            )
            UNION ALL
            SELECT NULL,block_id,decisions FROM dc_title_receipts
            WHERE source_key=?1 AND block_id BETWEEN ?5 AND ?6
        """, [source, low, high, len(ids) + 1, int(low) // 256, int(high) // 256])
        published = set()
        for row in rows:
            if row["block_id"] is None:
                published.add(row["external_post_id"])
            else:
                receipts[row["block_id"]] = title_receipt_times(row["decisions"])
        if len(published) <= len(ids):
            return published.intersection(ids), receipts
    # Sparse pages and ambiguous ranges use the original exact lookup.
    placeholders = ",".join("?" for _ in ids)
    rows = client.query(
        f"SELECT external_post_id FROM posts WHERE source_key=? AND external_post_id IN ({placeholders})",
        [source, *ids],
    )
    return {row["external_post_id"] for row in rows}, receipts


def stage_observations(client, target, posts, checked_at):
    """Return existing posts; enqueue new posts once and promote newly qualifying titles."""
    existing = []
    for offset in range(0, len(posts), 80):
        chunk = posts[offset:offset + 80]
        ids = [str(post["external_post_id"]) for post in chunk]
        published, receipts = _prior_observations(client, target.key, ids)
        incoming, titles = [], {}
        for post in chunk:
            if str(post["external_post_id"]) in published:
                existing.append(post)
            elif _groupable(post):
                key = str(post["external_post_id"])
                # Receipts only suppress repeat title review. A later promotion
                # to mandatory body review must bypass them, even in one batch.
                block, slot = divmod(int(key), 256)
                if str(slot) not in receipts.get(block, {}):
                    titles.setdefault(key, post)
            else:
                incoming.append(post)
        statements = []
        if incoming:
            statements.append((f"""
                INSERT INTO dc_curation_queue(source_key,external_post_id,stage,payload,available_at)
                SELECT ?, value->>'external_post_id',
                       CASE WHEN value->>'qualifies_by'='none' THEN 'title' ELSE 'body' END,
                       value, ? FROM json_each(?) AS j
                WHERE {_UNPUBLISHED}
                  AND (value->>'qualifies_by'!='none' OR NOT EXISTS (
                    SELECT 1 FROM dc_title_receipts r WHERE r.source_key=?1
                    AND r.block_id=CAST(j.value->>'external_post_id' AS INTEGER)/256
                    AND {_RECEIVED}
                ))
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
