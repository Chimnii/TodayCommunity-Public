"""Bounded rank upkeep after a collection attempt with committed D1 writes."""

import os
import time
from pathlib import Path

from crawler.d1 import D1Client, D1BudgetExceeded, D1QuotaExceeded, d1_usage_summary, split_sql_statements

_REPACK_SQL = Path(__file__).resolve().parents[1] / "cloudflare" / "archive_rank_repack.sql"
_MAX_MAINTENANCE_POSTS = 8192
_READY = """
SELECT mode,
       (SELECT group_key FROM archive_rank_groups
        WHERE needs_work = 1 AND
          (SELECT SUM(json_extract(value, '$[2]')) FROM json_each(cells_json)) <= ?
        ORDER BY group_key LIMIT 1) AS pending,
       EXISTS (SELECT 1 FROM archive_rank_groups WHERE needs_work = 1) AS has_work
FROM archive_rank_state WHERE id = 1
"""


def finish_rank_maintenance(client: D1Client | None) -> dict | None:
    """Preserve the collection's result even if optional upkeep fails or times out."""
    if not isinstance(client, D1Client) or os.environ.get("TC_ARCHIVE_RANK_MAINTENANCE") != "1":
        return None
    if not client.usage_summary()["rows_written"]:
        return None
    budget = client.budget_status()
    if budget["quota_exhausted"] or budget["stop_reason"]:
        return {"status": "collection_budget"}
    # A configured collection budget applies to its original work only.
    # The optional batch can exceed every existing default run profile.
    if budget["enabled"]:
        return {"status": "collection_budget"}

    started = time.monotonic()
    worker = D1Client(client.account_id, client.database_id, client.api_token, timeout_seconds=2)
    try:
        state, = worker.query(_READY, [_MAX_MAINTENANCE_POSTS], label="rank.maintenance")
        if state["mode"] == "off":
            status = "off"
        elif not state["pending"]:
            status = "oversized" if state["has_work"] else "idle"
        else:
            statements = split_sql_statements(_REPACK_SQL.read_text(encoding="utf-8"))
            bound = [(sql, [state["pending"]] if "?1" in sql else []) for sql in statements]
            reply = worker.batch(bound, label="rank.maintenance")
            outcome, = reply[-1]["results"]
            status = "off" if outcome["mode"] == "off" else "repacked" if outcome["repacked"] else "deferred"
        result = {"status": status}
    except (D1BudgetExceeded, D1QuotaExceeded):
        result = {"status": "budget"}
    except Exception as exc:
        # A timeout may leave the outcome unknown. Each batch checks the group
        # again, so the next successful collection can retry the remaining work.
        result = {"status": "error", "error_type": type(exc).__name__}
    return {**result, "elapsed_ms": round((time.monotonic() - started) * 1000, 2),
            "d1_usage": d1_usage_summary(worker)}
