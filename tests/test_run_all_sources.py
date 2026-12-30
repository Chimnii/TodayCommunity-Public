from __future__ import annotations

import io
import json
import os
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
from unittest.mock import patch
from urllib.error import HTTPError

from crawler.collection_health import result_health
from crawler.d1 import D1Client
from crawler.jobs.run_all_sources import (
    CYCLE_MODE_BACKFILL,
    CYCLE_MODE_HOT,
    dc_cycle_config,
    iter_github_scheduled_targets,
    main,
    run_all_targets,
)
from crawler.targets import get_target, iter_targets
from tests.test_run_cycle import SqliteClient, page_html, row


class FakeResponse:
    def __init__(self, payload: dict) -> None:
        self.payload = payload

    def __enter__(self) -> "FakeResponse":
        return self

    def __exit__(self, exc_type, exc, traceback) -> None:
        return None

    def read(self) -> bytes:
        return json.dumps(self.payload).encode("utf-8")


class RunAllSourcesTests(unittest.TestCase):
    def test_connection_reset_on_close_cannot_undo_a_confirmed_dc_block(self):
        class Disconnect(io.BytesIO):
            status = 200
            headers = {"CF-Mitigated": "challenge"}

            def close(self):
                super().close()
                raise ConnectionResetError("connection lost during cleanup")

        url = get_target("dcinside-singularity").list_url_template.format(page=1)
        for status in (403, 200):
            with self.subTest(status=status):
                stream = Disconnect()

                def open_url(*args, **kwargs):
                    if status == 403:
                        raise HTTPError(url, status, "blocked", stream.headers, stream)
                    return stream

                with patch.dict(os.environ, {}, clear=True), \
                     patch("crawler.jobs.scan_new_posts.request.urlopen", side_effect=open_url) as transport:
                    result = run_all_targets(mode="hot")
                self.assertTrue(stream.closed)
                transport.assert_called_once()
                first, second = result["results"]
                self.assertEqual(first["status"], "blocked")
                self.assertEqual(first["block_response"]["cf_mitigated"], "challenge")
                self.assertEqual(second["source_requests"], 0)

    def test_dc_cli_reports_only_the_observed_challenge_and_does_not_retry(self):
        url = "https://gall.dcinside.com/mgallery/board/lists/?id=thesingularity&page=1"
        for mode, status in (("hot", 403), ("backfill", 503)):
            with self.subTest(mode=mode):
                headers = {"cF-mITIGATED": "challenge", "CF-Ray": "0123456789abcdef-ICN",
                           "Set-Cookie": "private-cookie", "Location": "/private-location"}
                error = HTTPError(url, status, "private-reason", headers, io.BytesIO(b"private-body"))
                output = io.StringIO()
                with patch.dict(os.environ, {}, clear=True), \
                     patch("sys.argv", ["run_all_sources", "--mode", mode]), \
                     patch("crawler.jobs.scan_new_posts.request.urlopen", side_effect=error) as transport, \
                     redirect_stdout(output), self.assertRaises(SystemExit) as stopped:
                    main()
                self.assertEqual(stopped.exception.code, 1)
                transport.assert_called_once()
                self.assertEqual(transport.call_args.args[0].full_url, url)
                self.assertNotIn("private-", output.getvalue())
                first, second = json.loads(output.getvalue())["results"]
                self.assertFalse(first["persisted"])
                self.assertEqual(first["source_requests"], 1)
                self.assertEqual(first["block_response"], {
                    "http_status": status, "same_origin": True,
                    "cf_mitigated": "challenge", "cf_ray": "0123456789abcdef-ICN",
                })
                self.assertEqual(second["stop_reason"], "origin_blocked")
                self.assertEqual(second["source_requests"], 0)
                self.assertNotIn("block_response", second)

    def test_dc_block_is_not_replayed_as_a_response_during_shared_cooldown(self):
        db = SqliteClient()
        self.addCleanup(db.connection.close)
        url = get_target("dcinside-singularity").list_url_template.format(page=1)
        ray = "0123456789abcdef-ICN"
        error = HTTPError(url, 403, "blocked", {"CF-Ray": ray}, None)
        with patch.dict(os.environ, {}, clear=True), \
             patch("crawler.jobs.scan_new_posts.request.urlopen", side_effect=error) as transport:
            blocked = run_all_targets(mode="hot", client=db)
            deferred = run_all_targets(mode="backfill", client=db)
        transport.assert_called_once()
        self.assertEqual(blocked["results"][0]["block_response"], {
            "http_status": 403, "same_origin": True, "cf_ray": ray,
        })
        self.assertEqual(deferred["status"], "completed")
        self.assertEqual(result_health(deferred, "dc")["pipeline"], "deferred")
        self.assertEqual([r["source_requests"] for r in deferred["results"]], [0, 0])
        self.assertNotIn("block_response", json.dumps(deferred))
        states = db.query("SELECT last_blocked_at, blocked_until FROM source_state WHERE blocked_until IS NOT NULL")
        self.assertEqual(len(states), 2)
        for state in states:
            self.assertEqual(datetime.fromisoformat(state["blocked_until"]) -
                             datetime.fromisoformat(state["last_blocked_at"]), timedelta(hours=6))
        self.assertNotIn(ray, "\n".join(db.connection.iterdump()))
        self.assertEqual(db.query("SELECT * FROM posts"), [])
        self.assertEqual(db.query("SELECT * FROM dc_curation_queue"), [])

    def test_dc_valid_listings_stage_new_candidates_without_claiming_publication(self):
        db = SqliteClient()
        self.addCleanup(db.connection.close)
        kst = datetime.now(timezone(timedelta(hours=9)))
        html = page_html(row(12, (kst - timedelta(minutes=5)).strftime("%Y-%m-%d %H:%M:%S"), upvotes=5),
                         row(11, (kst - timedelta(hours=4)).strftime("%Y-%m-%d %H:%M:%S")))
        responses = [io.BytesIO(html.replace("thesingularity", board).encode())
                     for board in ("thesingularity", "ai_utilize")]
        with patch.dict(os.environ, {}, clear=True), \
             patch("crawler.jobs.scan_new_posts.request.urlopen", side_effect=responses) as transport:
            sweep = run_all_targets(mode="hot", client=db)
        self.assertEqual(transport.call_count, 2)
        self.assertEqual(sweep["status"], "completed", sweep)
        for result in sweep["results"]:
            self.assertNotIn("block_response", result)
            self.assertEqual(result["source_requests"], 1)
            phase = result["phases"][0]
            self.assertEqual((phase["scanned_posts"], phase["matched_posts"], phase["hot_persisted_posts"]),
                             (2, 1, 0))
        self.assertEqual(db.query("SELECT source_key FROM dc_curation_queue WHERE stage='body' ORDER BY source_key"),
                         [{"source_key": "dcinside-ai-utilize"}, {"source_key": "dcinside-singularity"}])
        self.assertEqual(db.query("SELECT * FROM posts"), [])

    def test_sweep_result_exposes_the_callers_aggregate_d1_usage(self) -> None:
        client = D1Client("account", "database", "token")
        payload = {
            "success": True,
            "errors": [],
            "result": [
                {
                    "success": True,
                    "results": [],
                    "meta": {"rows_read": 9, "rows_written": 2},
                }
            ],
        }

        def runner(target, mode, run_client):
            run_client.query("SELECT private_value", label="coverage")
            return {"target": target.key, "status": "completed"}

        with patch(
            "crawler.d1.request.urlopen",
            return_value=FakeResponse(payload),
        ):
            result = run_all_targets(
                mode=CYCLE_MODE_HOT,
                client=client,
                targets=(get_target("dcinside-singularity"),),
                runner=runner,
            )

        self.assertEqual(result["d1_usage"]["request_count"], 1)
        self.assertEqual(result["d1_usage"]["rows_read"], 9)
        self.assertEqual(result["d1_usage"]["rows_written"], 2)
        self.assertEqual(
            result["d1_usage"]["labels"]["coverage"]["rows_read"],
            9,
        )

    def test_github_scheduled_sweeps_exclude_retired_zeus_in_both_modes(self) -> None:
        scheduled_keys = [target.key for target in iter_github_scheduled_targets()]
        self.assertEqual(
            [target.key for target in iter_targets()],
            [
                "dcinside-singularity",
                "dcinside-ai-utilize",
                "dcinside-zeus-pride",
                "fmkorea-best-munich-search",
                "fmkorea-best-bayern-search",
                "fmkorea-bayern-board",
            ],
        )
        self.assertEqual(
            scheduled_keys,
            [
                "dcinside-singularity",
                "dcinside-ai-utilize",
            ],
        )

        for mode in (CYCLE_MODE_HOT, CYCLE_MODE_BACKFILL):
            with self.subTest(mode=mode):
                calls = []

                def runner(target, selected_mode, client):
                    calls.append((target.key, selected_mode, client))
                    return {"target": target.key, "status": "completed"}

                result = run_all_targets(mode=mode, runner=runner)

                self.assertEqual([key for key, _, _ in calls], scheduled_keys)
                self.assertEqual(
                    [selected_mode for _, selected_mode, _ in calls],
                    [mode] * len(scheduled_keys),
                )
                self.assertEqual(result["target_count"], 2)
                self.assertEqual(result["failure_count"], 0)
                self.assertEqual(result["status"], "completed")

    def test_one_failure_does_not_stop_an_independent_origin(self) -> None:
        calls = []

        def runner(target, mode, client):
            calls.append(target.key)
            if target.key == "dcinside-singularity":
                return {"target": target.key, "status": "blocked"}
            return {"target": target.key, "status": "completed"}

        result = run_all_targets(
            mode=CYCLE_MODE_BACKFILL,
            targets=iter_targets(),
            runner=runner,
        )

        self.assertEqual(
            calls,
            [
                "dcinside-singularity",
                "fmkorea-best-munich-search",
                "fmkorea-best-bayern-search",
                "fmkorea-bayern-board",
            ],
        )
        self.assertEqual(result["results"][1]["stop_reason"], "origin_blocked")
        self.assertEqual(result["status"], "failed")

    def test_existing_cooldown_skips_same_origin_without_failing_sweep(self) -> None:
        calls = []

        def runner(target, mode, client):
            calls.append(target.key)
            if target.key in {
                "dcinside-singularity",
                "fmkorea-best-munich-search",
            }:
                return {"target": target.key, "status": "cooldown"}
            raise AssertionError("a same-origin feed should not be requested")

        result = run_all_targets(
            mode=CYCLE_MODE_HOT,
            targets=iter_targets(),
            runner=runner,
        )

        self.assertEqual(
            calls,
            ["dcinside-singularity", "fmkorea-best-munich-search"],
        )
        self.assertEqual(
            [item["status"] for item in result["results"]],
            [
                "cooldown",
                "cooldown",
                "cooldown",
                "cooldown",
                "cooldown",
                "cooldown",
            ],
        )
        self.assertEqual(result["status"], "completed")

    def test_singularity_manual_override_does_not_change_agent_policy(self) -> None:
        override = {
            "TC_HOT_LOOKBACK_MINUTES": "600",
            "TC_HOT_MAX_SECONDS": "300",
            "TC_CYCLE_MAX_SECONDS": "300",
        }
        with patch.dict(os.environ, override, clear=False):
            singularity = dc_cycle_config(
                get_target("dcinside-singularity"), CYCLE_MODE_HOT
            )
            agent = dc_cycle_config(
                get_target("dcinside-ai-utilize"), CYCLE_MODE_HOT
            )

        self.assertEqual(singularity.hot_lookback_minutes, 600)
        self.assertEqual(singularity.hot_max_seconds, 300)
        self.assertEqual(agent.hot_lookback_minutes, 180)
        self.assertEqual(agent.hot_max_seconds, 240)

    def test_scheduled_sweep_never_reserves_time_for_history(self) -> None:
        for target_key in (
            "dcinside-singularity",
            "dcinside-ai-utilize",
            "dcinside-zeus-pride",
        ):
            with self.subTest(target=target_key):
                with patch.dict(os.environ, {"TC_DEEP_RESERVED_SECONDS": "300"}, clear=True):
                    config = dc_cycle_config(
                        get_target(target_key), CYCLE_MODE_BACKFILL
                    )
                self.assertEqual(config.deep_reserved_seconds, 0)
                self.assertTrue(config.recent_first)
                self.assertTrue(config.recent_only)
                self.assertTrue(dc_cycle_config(get_target(target_key), CYCLE_MODE_HOT).recent_only)
                self.assertLess(
                    config.hot_max_seconds + config.deep_reserved_seconds,
                    config.cycle_max_seconds,
                )

    def test_unknown_mode_is_rejected_before_any_target_runs(self) -> None:
        with self.assertRaises(ValueError):
            run_all_targets(mode="full", runner=lambda *_: {})


if __name__ == "__main__":
    unittest.main()
