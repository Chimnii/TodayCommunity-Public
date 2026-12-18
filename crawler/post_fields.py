"""Lossless post fields. Changing an existing encoding needs a new version."""
from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone

from crawler.targets import canonical_post_key
from crawler.timestamps import canonical_utc, canonicalize_utc_text

# One immutable boundary on *source time*, independent of arrival or board.
# All earlier values start with a digit, so SQLite BINARY and rank cursors
# order both representations identically. Never mix numeric and text keys.
POST_TIME_START = "2026-12-18T06:00:00Z"
POST_TIME_MIN = 1797573600
POST_TIME_MAX = 253402300799
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def observation_sql(field, table="posts"):
    """Resolve FM search observations in the same snapshot as the post.

    Keep the compact fetched-at marker and the physical archive placeholder.
    Their ordinary decoders need the effective last observation only.
    """
    if field not in ("last_seen_at", "fetched_at", "post_url") or table not in ("p", "posts"):
        raise ValueError("Unknown observation column")
    raw = f"{table}.{field}"
    stamp = f"""json_extract((SELECT stamps FROM fm_search_times),'$."' || {table}.id || '"')"""
    marker = f" AND {raw}<>'='" if field == "fetched_at" else ""
    value = stamp
    if field == "post_url":
        # The same post can occur on both pages with different search URLs.
        # A frame from a clock-only writer has no override for its timestamp.
        value = f"""coalesce(json_extract((SELECT links FROM fm_search_times),
            '$."' || {stamp} || '"."' || {table}.id || '"'),{raw})"""
    return f"""CASE WHEN {table}.archive_key='fmkorea-munich'{marker}
              AND {table}.post_url NOT GLOB 'd1p[12]:*'
              AND {stamp}>{table}.last_seen_at THEN {value} ELSE {raw} END"""


def post_time_key(value: str) -> str:
    """Canonical UTC for the old range, fixed-width Unix seconds thereafter."""
    utc = canonicalize_utc_text(value)
    if utc < POST_TIME_START:
        return utc
    seconds = int(datetime.fromisoformat(utc[:-1] + "+00:00").timestamp())
    return f"U{seconds:012d}"


def stored_observation(first, last, fetched):
    """Values for fetched_at, first_seen_at, first_seen_s, last_seen_at.

    Game and AI publication may follow initial discovery by hours or days.
    Keep an older first observation with non-second precision verbatim.
    """
    seconds = None
    if isinstance(first, str) and len(first) == 20 and first.endswith("Z"):
        try:
            moment = datetime.fromisoformat(first[:-1] + "+00:00")
            if canonical_utc(moment) == first:
                seconds = (moment - _EPOCH) // timedelta(seconds=1)
                first = ""
        except ValueError:
            pass
    return "=" if fetched == last else fetched, first, seconds, last


def expand_post_time(value):
    if not isinstance(value, str) or not value.startswith("U"):
        return value
    if not re.fullmatch(r"U[0-9]{12}", value) or not POST_TIME_MIN <= int(value[1:]) <= POST_TIME_MAX:
        raise ValueError("Invalid compact post timestamp")
    return canonical_utc(_EPOCH + timedelta(seconds=int(value[1:])))


_BOARDS = {
    "s": ("dcinside-singularity", "thesingularity"),
    "a": ("dcinside-ai-utilize", "ai_utilize"),
}
_BASE = "https://gall.dcinside.com/mgallery/board/view/?id="


def dc_key_prefix(target):
    """Only namespaces with one permanent (source, board) identity qualify."""
    for code, (source, board) in _BOARDS.items():
        archive = "dcinside-agent-stack" if code == "a" else source
        if (target.key == source and target.archive_key == archive
                and target.canonical_namespace == f"dcinside:{board}"):
            return "~" + code
    return None


def stored_post_key(target, external_id):
    prefix = dc_key_prefix(target)
    if prefix and re.fullmatch(r"[1-9][0-9]{0,17}", external_id):
        return prefix + external_id
    return canonical_post_key(target, external_id)


def expand_post_key(key):
    # A full key always contains a colon. Never shorten arbitrary namespaces.
    if not isinstance(key, str) or not key.startswith("~") or ":" in key:
        return key
    if not re.fullmatch(r"~[sa][1-9][0-9]{0,17}", key):
        raise ValueError("Invalid compact DC post key")
    return f"dcinside:{_BOARDS[key[1]][1]}:{key[2:]}"


def expand_post_url(url, external_id):
    if not isinstance(url, str) or not url.startswith("dc1:"):
        return url
    match = re.fullmatch(r"dc1:([sa]):([1-9][0-9]{0,7})", url)
    if not match or not re.fullmatch(r"[1-9][0-9]{0,17}", str(external_id)):
        raise ValueError("Invalid compact DC post link")
    code, page = match.groups()
    return f"{_BASE}{_BOARDS[code][1]}&no={external_id}&page={page}"


def compact_post_url(source, external_id, url):
    """Use the template only on byte-for-byte equality. Preserve other links."""
    if not isinstance(url, str) or not url.startswith(_BASE):
        return url
    if not re.fullmatch(r"[1-9][0-9]{0,17}", str(external_id)):
        return url
    page = url.rpartition("&page=")[-1]
    if re.fullmatch(r"[1-9][0-9]{0,7}", page):
        for code, (key, _) in _BOARDS.items():
            if source == key:
                token = f"dc1:{code}:{page}"
                if expand_post_url(token, external_id) == url:
                    return token
    return url


def expand_post_fields(row):
    """Project a row in place. May also receive partial export columns."""
    if "created_at" in row:
        row["created_at"] = expand_post_time(row["created_at"])
    if "canonical_post_key" in row:
        row["canonical_post_key"] = expand_post_key(row["canonical_post_key"])
    seconds = row.pop("first_seen_s", None)
    if seconds is not None:
        if type(seconds) is not int or row["first_seen_at"] != "":
            raise ValueError("Invalid first-seen timestamp")
        row["first_seen_at"] = datetime.fromtimestamp(seconds, timezone.utc).isoformat().replace("+00:00", "Z")
    if row.get("fetched_at") == "=":
        row["fetched_at"] = row["last_seen_at"]
    if "post_url" in row:
        row["post_url"] = expand_post_url(row["post_url"], row.get("external_post_id"))
    return row
