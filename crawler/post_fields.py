"""Lossless community fields. Changing an existing URL template needs a new version."""
from __future__ import annotations

import re
from datetime import datetime, timezone

_BOARDS = {
    "s": ("dcinside-singularity", "thesingularity"),
    "a": ("dcinside-ai-utilize", "ai_utilize"),
}
_BASE = "https://gall.dcinside.com/mgallery/board/view/?id="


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
