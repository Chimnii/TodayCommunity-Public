from __future__ import annotations

import json
import re
import sqlite3
import unittest
from dataclasses import asdict, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable, Optional
from unittest.mock import patch

from crawler.coverage import (
    CoverageAbsence,
    CoverageInterval,
    normalize_effective_coverage,
)
from crawler.jobs.run_cycle import (
    CYCLE_MODE_BACKFILL,
    CYCLE_MODE_HOT,
    CrawlCycle,
    CycleConfig,
    PhaseSummary,
    finalization_eligibility_is_id_suffix,
    recent_coverage_sample,
    select_history_target,
    status_requires_failure_exit,
)
from crawler.jobs.scan_new_posts import (
    CrawlBlockedError,
    CrawlSourceError,
    CrawlTimeoutError,
    CrawlTransientError,
    update_finalized_posts,
    upsert_posts,
)
from crawler.parsers.dcinside import DcinsidePost
from crawler.runtime import (
    BACKFILL_PHASE,
    HOT_PHASE,
    CycleBlocked,
    CycleRuntime,
    RuntimeLimitReached,
)
from crawler.targets import get_target


FIXED_NOW = datetime(2026, 7, 16, 12, 0, 0, tzinfo=timezone.utc)


def row(
    post_id: int,
    created_at_kst: str,
    upvotes: int = 0,
    comments: int = 0,
    title_markup: Optional[str] = None,
) -> str:
    title = title_markup if title_markup is not None else f"post {post_id}"
    return f"""
    <tr class="ub-content" data-no="{post_id}" data-type="icon_txt">
      <td class="gall_subject">일반</td>
      <td class="gall_tit"><a href="/mgallery/board/view/?id=thesingularity&amp;no={post_id}">{title}</a><span class="reply_num">[{comments}]</span></td>
      <td class="gall_date" title="{created_at_kst}">07.16</td>
      <td class="gall_recommend">{upvotes}</td>
    </tr>
    """


def page_html(*rows: str) -> str:
    return "<table>" + "".join(rows) + "</table>"


def pagination_html(current_page: int, last_page: int) -> str:
    links = [f'<em>{current_page}</em>']
    if current_page < last_page:
        links.append(
            '<a class="page_next" '
            f'href="/mgallery/board/lists/?id=thesingularity&amp;page={current_page + 1}">'
            '다음</a>'
        )
    links.append(
        '<a class="page_end" '
        f'href="/mgallery/board/lists/?id=thesingularity&amp;page={last_page}">'
        '끝</a>'
    )
    return '<div class="bottom_paging_box">' + "".join(links) + "</div>"


class MappingFetcher:
    def __init__(
        self,
        pages,
        blocked_page: Optional[int] = None,
        *,
        last_page: int = 100000,
        last_pages=None,
        rendered_pages=None,
        include_navigation: bool = True,
    ) -> None:
        self.pages = pages
        self.blocked_page = blocked_page
        self.last_page = last_page
        self.last_pages = last_pages or {}
        self.rendered_pages = rendered_pages or {}
        self.include_navigation = include_navigation
        self.requested_pages = []

    def __call__(self, url: str, timeout_seconds: float) -> str:
        match = re.search(r"[?&]page=(\d+)", url)
        page = int(match.group(1)) if match else 1
        self.requested_pages.append(page)
        if page == self.blocked_page:
            raise CrawlBlockedError("test block")
        html = self.pages.get(page, self.pages[max(self.pages)])
        if not self.include_navigation:
            return html
        rendered_page = self.rendered_pages.get(page, page)
        last_page = self.last_pages.get(page, self.last_page)
        return html + pagination_html(rendered_page, last_page)


class FakeClock:
    def __init__(self) -> None:
        self.now = 0.0

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds

    def advance(self, seconds: float) -> None:
        self.now += seconds


class TimedFetcher(MappingFetcher):
    def __init__(self, pages, clock: FakeClock) -> None:
        super().__init__(pages)
        self.clock = clock
        self.timeouts = []

    def __call__(self, url: str, timeout_seconds: float) -> str:
        self.timeouts.append(timeout_seconds)
        self.clock.advance(timeout_seconds)
        return super().__call__(url, timeout_seconds)


class SqliteClient:
    def __init__(self) -> None:
        self.connection = sqlite3.connect(":memory:")
        schema = (
            Path(__file__).resolve().parents[1] / "cloudflare" / "schema.sql"
        ).read_text(encoding="utf-8")
        self.connection.executescript(schema)

    def query(self, sql: str, params: Optional[Iterable[object]] = None):
        cursor = self.connection.execute(sql, list(params or []))
        if cursor.description:
            columns = [item[0] for item in cursor.description]
            return [dict(zip(columns, row)) for row in cursor.fetchall()]
        self.connection.commit()
        return []


class RecordingSqliteClient(SqliteClient):
    def __init__(self) -> None:
        super().__init__()
        self.sql_queries = []

    def query(self, sql: str, params: Optional[Iterable[object]] = None):
        self.sql_queries.append(sql)
        return super().query(sql, params)


class FailingPostClient(SqliteClient):
    def query(self, sql: str, params: Optional[Iterable[object]] = None):
        if "INSERT INTO posts" in sql:
            raise RuntimeError("injected post write failure")
        return super().query(sql, params)


class FailingSecondPostBatchClient(SqliteClient):
    def __init__(self) -> None:
        super().__init__()
        self.post_write_calls = 0

    def query(self, sql: str, params: Optional[Iterable[object]] = None):
        if "INSERT INTO posts" in sql:
            self.post_write_calls += 1
            if self.post_write_calls == 2:
                raise RuntimeError("injected second post batch failure")
        return super().query(sql, params)


class FailingAbsenceClient(SqliteClient):
    def query(self, sql: str, params: Optional[Iterable[object]] = None):
        if "INSERT INTO coverage_absences" in sql:
            raise RuntimeError("injected absence write failure")
        return super().query(sql, params)


class FailingAbsenceDeleteClient(SqliteClient):
    def query(self, sql: str, params: Optional[Iterable[object]] = None):
        if "DELETE FROM coverage_absences" in sql:
            raise RuntimeError("injected absence delete failure")
        return super().query(sql, params)


def config() -> CycleConfig:
    return CycleConfig(
        finalization_age_hours=24,
        hot_lookback_minutes=60,
        hot_max_seconds=300,
        cycle_max_seconds=1500,
        min_request_interval_seconds=0.001,
    )


def runtime(settings: CycleConfig) -> CycleRuntime:
    return CycleRuntime(
        min_request_interval_seconds=settings.min_request_interval_seconds,
        total_seconds=settings.cycle_max_seconds,
        hot_seconds=settings.hot_max_seconds,
    )


class ExitStatusTests(unittest.TestCase):
    def test_only_blocked_and_failed_results_fail_the_action(self) -> None:
        for status in ("completed", "partial", "cooldown"):
            with self.subTest(status=status):
                self.assertFalse(status_requires_failure_exit(status))

        for status in ("blocked", "failed"):
            with self.subTest(status=status):
                self.assertTrue(status_requires_failure_exit(status))


def post(post_id: int, created_at: str, upvotes: int = 5) -> DcinsidePost:
    return DcinsidePost(
        external_post_id=str(post_id),
        subject="일반",
        title=f"post {post_id}",
        post_url=f"https://example.com/{post_id}",
        created_at=created_at,
        created_at_raw=created_at,
        created_at_basis="source",
        created_at_precision="second",
        upvotes=upvotes,
        comments=0,
        qualifies_by="upvotes" if upvotes >= 5 else "none",
    )


class CrawlCycleTests(unittest.TestCase):
    def scheduled_cycle(self, pages, *, mode=CYCLE_MODE_BACKFILL, last_page=50):
        from crawler.jobs.run_all_sources import dc_cycle_config
        target = get_target("dcinside-singularity")
        settings = replace(dc_cycle_config(target, mode), min_request_interval_seconds=0.001,
                           finalization_age_hours=12)
        return CrawlCycle(target=target, config=settings, runtime=runtime(settings),
                          fetcher=MappingFetcher(pages, last_page=last_page), cycle_started_at=FIXED_NOW,
                          mode=mode, client=SqliteClient())

    def test_scheduled_finalizer_clips_old_tail_and_skips_history_even_without_coverage(self):
        cycle = self.scheduled_cycle({
            1: page_html(row(11, "2026-07-16 09:00:01", upvotes=6),
                         row(10, "2026-07-16 09:00:00", upvotes=6)),
            2: page_html(row(9, "2026-07-15 09:00:00", upvotes=6),
                         row(8, "2026-07-15 08:59:59", upvotes=6)),
        })
        with patch.object(cycle, "_run_historical_backfill", side_effect=AssertionError), \
             patch.object(cycle, "_sync_confirmed_deletions", side_effect=AssertionError):
            result = cycle.run()
        self.assertEqual(result["status"], "completed")
        self.assertEqual([p["run_type"] for p in result["phases"]], ["finalize_recent"])
        self.assertEqual(result["phases"][0]["stop_reason"], "recent_window_reached")
        self.assertEqual(cycle.fetcher.requested_pages, [1, 2])
        self.assertEqual([(r.oldest_post_id, r.newest_post_id) for r in cycle.coverage], [(9, 10)])
        self.assertEqual(cycle.client.query("SELECT external_post_id FROM posts ORDER BY id"),
                         [{"external_post_id": "10"}, {"external_post_id": "9"}])
        self.assertEqual(cycle.client.query("SELECT run_type FROM crawl_runs"), [{"run_type": "finalize_recent"}])
        self.assertNotIn("history_frontier_exhausted", cycle.source_state.state_metadata)

    def test_scheduled_probe_treats_old_rows_as_older_bound_without_following_history_hint(self):
        cycle = self.scheduled_cycle({
            1: page_html(row(11, "2026-07-16 10:00:00", upvotes=6)),
            2: page_html(row(10, "2026-07-16 09:00:00", upvotes=6)),
            3: page_html(row(9, "2026-06-15 08:59:59", upvotes=6)),
        })
        cycle.source_state.state_metadata.update(finalize_page_hint=3, history_page_hint=42)
        result = cycle.run()
        self.assertEqual(result["status"], "completed")
        self.assertEqual(cycle.fetcher.requested_pages, [3, 2, 1, 3])
        self.assertEqual(cycle.source_state.state_metadata["history_page_hint"], 42)
        self.assertEqual(cycle.client.query("SELECT external_post_id FROM posts"), [{"external_post_id": "10"}])

    def test_scheduled_hot_and_finalizer_ignore_old_promotions_and_never_bridge_old_middle(self):
        for mode in [CYCLE_MODE_HOT, CYCLE_MODE_BACKFILL]:
            with self.subTest(mode=mode):
                cycle = self.scheduled_cycle({1: page_html(
                    row(13, "2026-07-16 09:00:00", upvotes=6),
                    row(12, "2026-04-16 09:00:00", upvotes=6),
                    row(11, "2026-07-16 08:00:00", upvotes=6))}, mode=mode, last_page=1)
                result = cycle.run()
                self.assertEqual(result["status"], "partial" if mode == CYCLE_MODE_BACKFILL else "completed")
                self.assertEqual(cycle.coverage, [])
                self.assertEqual(cycle.client.query("SELECT external_post_id FROM posts ORDER BY external_post_id"),
                                 [{"external_post_id": "11"}, {"external_post_id": "13"}])

    def test_scheduled_bumped_cutoff_probe_never_collects_old_promoted_row(self):
        cycle = self.scheduled_cycle({
            1: page_html(row(16, "2026-07-16 11:00:00"), row(5, "2026-04-16 09:00:00", upvotes=6),
                         row(15, "2026-07-16 10:00:00")),
            2: page_html(row(14, "2026-07-16 09:00:00", upvotes=6)),
        }, last_page=2)
        result = cycle.run()
        self.assertEqual(result["status"], "partial")
        self.assertEqual(cycle.client.query("SELECT external_post_id FROM posts"), [{"external_post_id": "14"}])
        self.assertEqual(cycle.coverage_absences, [])
        self.assertNotIn("history_frontier_exhausted", cycle.source_state.state_metadata)

    def test_one_off_history_requires_explicit_mode_and_target(self):
        from crawler.jobs.run_cycle import parse_args
        with patch("sys.argv", ["run_cycle"]):
            self.assertEqual(parse_args().mode, "hot")
        for mode in ("backfill", "full"):
            with patch("sys.argv", ["run_cycle", "--mode", mode]), patch("sys.stderr"):
                with self.assertRaises(SystemExit):
                    parse_args()
            with patch("sys.argv", ["run_cycle", "--mode", mode, "--target", "new-board"]):
                self.assertEqual(parse_args().target, "new-board")

    def test_mixed_title_receipts_keep_exact_decision_times_in_a_block(self):
        from crawler.dc_curation import title_receipt_times
        stamps = {"1": 1797110000, "t1797110001": "~00~0f~ff", "t1797110060": "~ab"}
        self.assertEqual(title_receipt_times(json.dumps(stamps)), {
            "0": 1797110001, "1": 1797110000, "15": 1797110001,
            "171": 1797110060, "255": 1797110001,
        })
        for invalid in ("~a", "~f0ff", "0a", "~01~", False, []):
            with self.assertRaises(ValueError):
                title_receipt_times(json.dumps({"t1797110000": invalid}))

    def test_receipt_membership_matches_all_256_slots_in_dense_sparse_and_large_posts(self):
        from crawler.dc_curation import pending_titles, stage_observations
        target = get_target("dcinside-singularity")
        stamp = "2026-12-12T06:00:00Z"
        selected = set(range(0, 256, 3)) | {1, 11, 16, 31, 241, 254}
        grouped = {"15": 12, "t1797110000": "".join(f"~{i:02x}" for i in sorted(selected - {15}))}
        for step, size in [(80, 12), (5, 12), (5, 4100)]:
            with self.subTest(step=step, size=size):
                client = SqliteClient()
                client.query("INSERT INTO dc_title_receipts VALUES(?,1,?)", [target.key, json.dumps(grouped)])
                posts = [dict(post(i, stamp, 0).__dict__, title="a" * size) for i in range(255, 513)]
                for start in range(0, len(posts), step):
                    stage_observations(client, target, posts[start:start + step], stamp)
                ready = pending_titles(client, target.key, stamp, 300)
                self.assertEqual({int(r["external_post_id"]) for r in ready},
                                 set(range(255, 513)) - {256 + i for i in selected})
                stage_observations(client, target, [post(511, stamp, 10).__dict__], stamp)
                self.assertEqual(client.query("SELECT external_post_id FROM dc_curation_queue WHERE stage='body'"),
                                 [{"external_post_id": "511"}])

    def test_dense_dc_pages_skip_receipts_but_keep_updates_and_promotions(self):
        from crawler.dc_curation import pending_titles, stage_observations
        client = RecordingSqliteClient()
        target = get_target("dcinside-singularity")
        stamp = "2026-12-12T03:00:00Z"
        settings = config()
        CrawlCycle(target=target, config=settings, runtime=runtime(settings),
                   client=client, fetcher=MappingFetcher({}), cycle_started_at=FIXED_NOW)
        upsert_posts(client, target, [post(254, stamp).__dict__, post(256, stamp).__dict__], stamp)
        client.query("INSERT INTO dc_title_receipts VALUES(?,0,?)", [target.key, '{"254":1,"255":2}'])
        client.query("INSERT INTO dc_title_receipts VALUES(?,1,?)", [target.key, '{"1":3,"2":4}'])
        client.query("INSERT INTO dc_title_receipts VALUES('other',1,?)", ['{"3":5}'])
        posts = [post(n, stamp, 8 if n == 258 else 0).__dict__ for n in range(261, 251, -1)]
        client.sql_queries.clear()
        visible = stage_observations(client, target, posts, stamp)
        self.assertEqual([x["external_post_id"] for x in visible], ["256", "254"])
        self.assertIn("BETWEEN", client.sql_queries[0])
        self.assertEqual(client.query("SELECT external_post_id FROM dc_curation_queue WHERE stage='body'"),
                         [{"external_post_id": "258"}])
        self.assertEqual([x["external_post_id"] for x in pending_titles(client, target.key, stamp, 10)],
                         ["252", "253", "259", "260", "261"])

    def test_staging_checks_for_publications_after_the_page_preflight(self):
        from crawler.dc_curation import pending_titles, stage_observations
        client = RecordingSqliteClient()
        target = get_target("dcinside-singularity")
        stamp = "2026-12-12T03:00:00Z"
        settings = config()
        CrawlCycle(target=target, config=settings, runtime=runtime(settings),
                   client=client, fetcher=MappingFetcher({}), cycle_started_at=FIXED_NOW)
        posts = [post(n, stamp, 0 if n % 2 else 8).__dict__ for n in range(100, 108)]
        upsert_posts(client, target, posts[:6], stamp)
        client.sql_queries.clear()
        with patch("crawler.dc_curation._prior_observations", return_value=(set(), {})):
            stage_observations(client, target, posts, stamp)
        self.assertEqual(len(client.sql_queries), 2)
        for sql in client.sql_queries:
            plan = client.connection.execute("EXPLAIN QUERY PLAN " + sql, [target.key, stamp, "[]"])
            self.assertTrue(any("SEARCH p USING COVERING INDEX" in detail and
                                "source_key=? AND external_post_id=?" in detail
                                for *_, detail in plan))
        self.assertEqual(client.query("SELECT external_post_id FROM dc_curation_queue"),
                         [{"external_post_id": "106"}])
        self.assertEqual([r["external_post_id"] for r in pending_titles(client, target.key, stamp, 10)], ["107"])

    def test_dense_lookup_caps_lexical_collisions_and_uses_exact_fallback(self):
        from crawler.dc_curation import _prior_observations
        client = RecordingSqliteClient()
        client.query("CREATE TABLE dc_test_ids(source_key TEXT,external_post_id TEXT, UNIQUE(source_key,external_post_id))")
        client.query("CREATE TEMP VIEW posts AS SELECT * FROM dc_test_ids")
        for n in [*range(1000, 1020), 100, 107]:
            client.query("INSERT INTO dc_test_ids VALUES('one',?)", [str(n)])
        client.query("INSERT INTO dc_test_ids VALUES('other','103')")
        dense = list(map(str, range(100, 108)))
        client.sql_queries.clear()
        self.assertEqual(_prior_observations(client, "one", dense)[0], {"100", "107"})
        self.assertEqual(len(client.sql_queries), 2)
        self.assertIn("LIMIT", client.sql_queries[0])
        self.assertIn(" IN ", client.sql_queries[1])
        for addition in ["099", "99", "1000", "n/a", "888", "٠١٢"]:
            with self.subTest(addition=addition):
                client.sql_queries.clear()
                actual, _ = _prior_observations(client, "one", dense + [addition])
                expected = {"100", "107", "1000"} if addition == "1000" else {"100", "107"}
                self.assertEqual(actual, expected)
                self.assertEqual(len(client.sql_queries), 1)
                self.assertIn(" IN ", client.sql_queries[0])

    def test_repeated_title_blocks_keep_their_first_observation(self):
        from crawler.dc_curation import pending_titles, stage_observations
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        stamp = "2026-12-01T01:00:00Z"
        posts = [{"external_post_id": str(n), "qualifies_by": "none", "title": str(n)}
                 for n in (255, 256, 257, 258, 1024)]
        client.query("INSERT INTO dc_title_receipts VALUES(?,1,?)", [target.key, '{"1":1797110000}'])
        stage_observations(client, target, posts, stamp)
        before = client.connection.total_changes
        stage_observations(client, target, [dict(post, title="changed") for post in posts], stamp)
        self.assertEqual(client.connection.total_changes, before)
        rows = pending_titles(client, target.key, stamp, 10)
        self.assertEqual({r["external_post_id"] for r in rows}, {"255", "256", "258", "1024"})
        self.assertTrue(all("changed" not in r["payload"] for r in rows))

    def test_dc_titles_obey_receipt_without_suppressing_new_qualification(self):
        from crawler.dc_curation import pending_titles, stage_observations
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        client.query("INSERT INTO dc_title_receipts VALUES(?,1,?)", [target.key, '{"1":1797110000}'])
        posts = [{"external_post_id": str(i), "qualifies_by": "none"} for i in (1, 257, 258)]
        stage_observations(client, target, posts, "2026-12-12T00:00:00Z")
        self.assertEqual({r["external_post_id"] for r in pending_titles(client, target.key, "2026-12-13", 10)},
                         {"1", "258"})
        stage_observations(client, target, [dict(posts[1], qualifies_by="subject")], "2026-12-12T01:00:00Z")
        self.assertEqual(client.query("SELECT external_post_id FROM dc_curation_queue WHERE stage='body'"),
                         [{"external_post_id": "257"}])

    def test_recent_first_skips_bump_and_finalizes_only_later_ordered_rows(self):
        pages = {
            1: page_html(row(110, "2026-07-16 20:59:00"), row(90, "2026-07-15 20:59:00", upvotes=5),
                         row(109, "2026-07-16 20:58:00")),
            2: page_html(row(108, "2026-07-16 20:30:00"), row(107, "2026-07-16 20:28:00")),
            3: page_html(row(106, "2026-07-15 21:00:01"), row(105, "2026-07-15 20:59:59", upvotes=5)),
            4: page_html(row(104, "2026-07-15 20:56:00"), row(70, "2026-07-15 20:50:00"),
                         row(103, "2026-07-15 20:55:00")),
            5: page_html(row(102, "2026-07-15 20:52:00"), row(101, "2026-07-15 20:51:00")),
        }
        settings = replace(config(), recent_first=True)
        client = SqliteClient()
        cycle = CrawlCycle(target=get_target("dcinside-singularity"), config=settings, runtime=runtime(settings),
                           fetcher=MappingFetcher(pages, last_page=5), cycle_started_at=FIXED_NOW,
                           mode=CYCLE_MODE_BACKFILL, client=client)
        result = cycle._run_recent_finalization()
        self.assertEqual(result.unordered_pages, [1, 4])
        # The cutoff probe and later scan count twice in diagnostics only.
        self.assertEqual(result.pages.count(4), 2)
        self.assertEqual(result.unverified_responses, {"edge_disorder": 3})
        self.assertEqual(cycle._result("partial", [result])["recent_coverage"], {
            "id_window": 5, "open_gaps": 1, "unchecked_ids": 2, "seen_in_gaps": 2,
        })
        self.assertEqual(result.status, "partial")
        self.assertFalse(result.target_complete)
        self.assertEqual(result.stop_reason, "ordered_pages_saved_with_gap")
        self.assertNotIn("history_frontier_exhausted", cycle.source_state.state_metadata)
        self.assertEqual(sorted((r.oldest_post_id, r.newest_post_id) for r in cycle.coverage),
                         [(101, 102), (105, 105)])
        self.assertEqual(client.query("SELECT * FROM coverage_absences"), [])
        self.assertEqual({x["external_post_id"] for x in client.query("SELECT external_post_id FROM posts")},
                         {"90", "105"})
        self.assertEqual(cycle.source_state.state_metadata["finalize_page_hint"], 3)
        # A new request, not the unordered observation above, must authorize
        # the actual correction. This cycle inherited a much older page hint.
        cycle.source_state.state_metadata["history_page_hint"] = 140
        pages[4] = page_html(row(104, "2026-07-15 20:56:00"), row(103, "2026-07-15 20:55:00"))
        repaired = cycle._run_historical_backfill()
        self.assertEqual(repaired.pages, [4])
        self.assertEqual(repaired.committed_intervals, 1)
        self.assertEqual([(r.oldest_post_id, r.newest_post_id) for r in cycle.coverage], [(101, 105)])
        self.assertEqual(client.query("SELECT * FROM coverage_absences"), [])
        self.assertFalse(repaired.target_complete)

    def test_gap_navigation_prefers_current_bracket_and_rejects_conflicting_evidence(self):
        settings = replace(config(), recent_first=True)
        cycle = CrawlCycle(target=get_target("dcinside-singularity"), config=settings, runtime=runtime(settings),
                           fetcher=MappingFetcher({}), cycle_started_at=FIXED_NOW, mode=CYCLE_MODE_BACKFILL)
        cycle._recent_id_ranges = {37: (1601674, 1601725), 39: (1601560, 1601617)}
        self.assertEqual(cycle._recent_gap_hint(1601673, 140), 38)
        self.assertEqual(cycle._recent_gap_hint(1601607, 140), 39)
        self.assertEqual(cycle._recent_gap_hint(1600001, 140), 140)
        cycle._recent_id_ranges[42] = (1601690, 1601750)
        self.assertEqual(cycle._recent_gap_hint(1601673, 140), 140)
        self.assertEqual(cycle._recent_gap_hint(1601700, 140), 140)
        self.assertEqual(cycle.coverage, [])
        self.assertEqual(cycle.coverage_absences, [])

    def test_successive_gap_probes_each_use_fresh_brackets_not_copied_intervals(self):
        key = "dcinside-singularity"
        settings = replace(config(), recent_first=True)
        old = "2026-07-15 20:56:00"
        pages = {3: page_html(row(100, old), row(99, old)),
                 7: page_html(row(60, old), row(59, old))}
        fetch = MappingFetcher(pages)
        cycle = CrawlCycle(target=get_target(key), config=settings, runtime=runtime(settings),
                           fetcher=fetch, cycle_started_at=FIXED_NOW, mode=CYCLE_MODE_BACKFILL)
        cycle.coverage = [CoverageInterval(key, a, b) for a, b in [(20, 58), (61, 98), (101, 120)]]
        cycle._recent_id_ranges = {2: (101, 120), 4: (85, 98), 6: (61, 67), 8: (50, 58)}
        cycle.source_state.state_metadata["history_page_hint"] = 140
        self.assertEqual(recent_coverage_sample(cycle.coverage, []),
                         {"id_window": 101, "open_gaps": 2, "unchecked_ids": 4})
        summary = cycle._run_historical_backfill()
        self.assertEqual(fetch.requested_pages, [3, 7])
        self.assertEqual((summary.committed_intervals, summary.deleted_posts), (2, 0))
        self.assertEqual(summary.stop_reason, "historical_extension_paused")
        self.assertEqual(recent_coverage_sample(cycle.coverage, []),
                         {"id_window": 101, "open_gaps": 0, "unchecked_ids": 0})

    def _make_unordered_gap_scan(self, pages=None, *, blocked=None):
        key = "dcinside-singularity"
        settings = replace(config(), recent_first=True)
        old = "2026-07-15 20:56:00"
        pages = {3: page_html(row(101, old), row(40, old), row(100, old, upvotes=5)),
                 7: page_html(row(60, old), row(59, old)), **(pages or {})}
        fetch = MappingFetcher(pages, blocked_page=blocked)
        cycle = CrawlCycle(target=get_target(key), config=settings, runtime=runtime(settings),
                           fetcher=fetch, cycle_started_at=FIXED_NOW, mode=CYCLE_MODE_BACKFILL)
        cycle.coverage = [CoverageInterval(key, a, b) for a, b in [(20, 58), (61, 98), (101, 120)]]
        cycle._recent_id_ranges = {2: (101, 120), 4: (85, 98), 6: (61, 67), 8: (50, 58)}
        return cycle, fetch

    def test_repeated_bump_on_newest_gap_still_allows_other_bounded_repairs(self):
        cycle, fetch = self._make_unordered_gap_scan()
        result = cycle._run_historical_backfill()
        self.assertEqual(fetch.requested_pages, [3, 7])
        self.assertEqual(result.stop_reason, "recent_gaps_probed_after_unordered")
        self.assertEqual((result.status, result.target_complete), ("partial", False))
        self.assertEqual((result.committed_intervals, result.matched_posts), (1, 1))
        self.assertEqual((result.confirmed_absences, result.deleted_posts), (0, 0))
        self.assertEqual(cycle.source_state.state_metadata["history_page_hint"], 3)
        self.assertNotIn("history_frontier_exhausted", cycle.source_state.state_metadata)
        self.assertEqual(select_history_target(cycle.coverage), (100, "gap"))
        self.assertEqual(recent_coverage_sample(cycle.coverage, []),
                         {"id_window": 101, "open_gaps": 1, "unchecked_ids": 2})

    def test_optional_gap_requests_never_certify_missing_unordered_or_outside_ids(self):
        old = "2026-07-15 20:56:00"
        fresh = "2026-07-16 20:56:00"
        for scenario, html in {
            "outside": page_html(row(60, old), row(19, old)),
            "moved": page_html(row(58, old), row(57, old)),
            "unordered": page_html(row(60, old), row(2, old), row(59, old)),
            "missing": page_html(row(61, old), row(58, old)),
            "suffix": page_html(row(60, old), row(59, fresh)),
            "broken": page_html(row(60, old), row(59, "")),
        }.items():
            with self.subTest(scenario=scenario):
                cycle, fetch = self._make_unordered_gap_scan({7: html})
                before = list(cycle.coverage)
                result = cycle._run_historical_backfill()
                self.assertEqual(fetch.requested_pages, [3, 7])
                self.assertEqual(cycle.coverage, before)
                self.assertEqual(cycle.coverage_absences, [])
                self.assertEqual((result.committed_intervals, result.deleted_posts), (0, 0))
                self.assertEqual((result.status, result.target_complete), ("partial", False))

    def test_other_gaps_stop_on_incomplete_input_block_or_reappearing_id(self):
        old = "2026-07-15 20:56:00"
        cycle, fetch = self._make_unordered_gap_scan({3: page_html(row(100, old), row(99, ""))})
        result = cycle._run_historical_backfill()
        self.assertEqual(fetch.requested_pages, [3])
        self.assertEqual((result.committed_intervals, result.target_complete), (0, False))
        cycle, fetch = self._make_unordered_gap_scan(blocked=7)
        with self.assertRaises(CycleBlocked):
            cycle._run_historical_backfill()
        self.assertEqual(fetch.requested_pages, [3, 7])
        cycle, fetch = self._make_unordered_gap_scan()
        cycle.coverage_absences = [CoverageAbsence("dcinside-singularity", 59, 1, 2, 60, 58)]
        result = cycle._run_historical_backfill()
        self.assertEqual(result.stop_reason, "absence_invalidated_reselect")
        self.assertEqual((result.committed_intervals, result.deleted_posts), (0, 0))
        self.assertEqual(cycle.coverage_absences, [])

    def test_bounded_older_probe_requires_consistent_fresh_ordered_steps(self):
        cycle, fetch = self._make_unordered_gap_scan()
        cycle._recent_id_ranges = {2: (101, 120), 4: (61, 80), 5: (41, 60), 6: (21, 40)}
        self.assertEqual(cycle._interior_probe_page(10), 0)
        cycle.observed_head_last_page = 7
        self.assertEqual(cycle._interior_probe_page(10), 7)
        cycle.observed_head_last_page = 6
        self.assertEqual(cycle._interior_probe_page(10), 0)
        cycle.observed_head_last_page = 99
        cycle._recent_id_ranges[4] = (70, 105)
        self.assertEqual(cycle._interior_probe_page(10), 0)
        cycle._recent_id_ranges[4] = (61, 63)
        self.assertEqual(cycle._interior_probe_page(10), 0)
        self.assertEqual(fetch.requested_pages, [])

    def test_small_page_shifts_require_four_disjoint_anchors_and_an_actual_gap_hit(self):
        old = "2026-07-15 20:56:00"
        key = "dcinside-singularity"
        for actual, commits in ((190, 1), (209, 0), (101, 0)):
            with self.subTest(actual=actual):
                cycle, fetch = self._make_unordered_gap_scan({
                    3: page_html(row(381, old), row(172, old), row(380, old)),
                    13: page_html(row(actual, old), row(actual - 1, old)),
                })
                cycle.observed_head_last_page = 50
                cycle._recent_id_ranges = {2: (381, 400),
                    **{4 + i: (341 - 19 * i, 360 - 19 * i) for i in range(7)}}
                cycle.coverage = [CoverageInterval(key, a, b) for a, b in
                                  [(381, 420), (191, 360), (100, 170)]]
                before = list(cycle.coverage)
                result = cycle._run_historical_backfill()
                self.assertEqual(fetch.requested_pages, [3, 13])
                self.assertEqual(result.gap_probe_routes["spaced_tail"], 1)
                self.assertNotIn("gap_probe_routes", json.loads(result.metadata()))
                self.assertEqual((result.status, result.target_complete), ("partial", False))
                self.assertEqual((result.committed_intervals, result.confirmed_absences, result.deleted_posts),
                                 (commits, 0, 0))
                self.assertEqual(select_history_target(cycle.coverage), (380, "gap"))
                if not commits:
                    self.assertEqual(cycle.coverage, before)

    def test_gap_route_counters_reject_short_conflicting_and_unbounded_samples(self):
        cycle, fetch = self._make_unordered_gap_scan()
        routes = {}
        cycle._recent_id_ranges = {i: (201 - 19 * i, 220 - 19 * i) for i in range(2, 8)}
        self.assertEqual(cycle._interior_probe_page(20, routes), 0)
        cycle.observed_head_last_page = 50
        self.assertEqual(cycle._interior_probe_page(20, routes), 0)
        cycle._recent_id_ranges[8] = (60, 79)
        self.assertEqual(cycle._interior_probe_page(20, routes), 0)
        cycle._recent_id_ranges[8] = (49, 68)
        cycle.observed_head_last_page = 9
        self.assertEqual(cycle._interior_probe_page(20, routes), 0)
        self.assertEqual(routes, {"no_verified_last_page": 1, "too_few_disjoint_pages": 1,
                                  "conflicting_bounds": 1, "past_last_page": 1})
        self.assertEqual(fetch.requested_pages, [])

    def test_alternate_repair_limits_distinct_probes_and_preserves_latest_gap(self):
        old = "2026-07-15 20:56:00"
        key = "dcinside-singularity"
        pages = {p: page_html(row(260 - p * 15, old), row(248 - p * 15, old), row(259 - p * 15, old))
                 for p in range(5, 14, 2)}
        # Consecutive unordered pages cannot authorize any coverage.
        cycle, fetch = self._make_unordered_gap_scan(pages)
        cycle.coverage = [CoverageInterval(key, 221 - i * 30, 248 - i * 30) for i in range(7)]
        cycle._recent_id_ranges = {2 + i * 2: (221 - i * 30, 248 - i * 30) for i in range(7)}
        before = list(cycle.coverage)
        result = cycle._run_historical_backfill()
        self.assertEqual(fetch.requested_pages, [3, 5, 7, 9, 11])
        self.assertEqual(result.status, "partial")
        self.assertEqual(cycle.coverage, before)

    def test_optional_gap_position_does_not_authorize_the_predicted_interval(self):
        old = "2026-07-15 20:56:00"
        key = "dcinside-singularity"
        for actual in [80, 92, 119]:
            with self.subTest(actual=actual):
                cycle, fetch = self._make_unordered_gap_scan({
                    3: page_html(row(201, old), row(50, old), row(200, old)),
                    9: page_html(row(actual, old), row(actual - 1, old)),
                })
                cycle.observed_head_last_page = 100
                cycle.coverage = [CoverageInterval(key, a, b) for a, b in
                                  [(201, 248), (101, 180), (21, 60)]]
                cycle._recent_id_ranges = {2: (201, 220), 4: (161, 180), 5: (141, 160), 6: (121, 140)}
                before = list(cycle.coverage)
                result = cycle._run_historical_backfill()
                self.assertEqual(fetch.requested_pages, [3, 9])
                self.assertEqual(result.committed_intervals, int(actual <= 100))
                expected = before + ([CoverageInterval(key, actual - 1, actual)] if actual <= 100 else [])
                self.assertEqual({item.key for item in cycle.coverage}, {item.key for item in expected})
                self.assertEqual(select_history_target(cycle.coverage), (200, "gap"))
                self.assertEqual((result.confirmed_absences, result.deleted_posts), (0, 0))

    def test_optional_gap_requests_respect_remaining_time_and_the_recent_window(self):
        cycle, fetch = self._make_unordered_gap_scan()
        original = cycle._fetch_page
        def limited(page, phase, **kwargs):
            if page == 7:
                raise RuntimeLimitReached(scope="cycle", phase=phase, reason="request_timeout_budget")
            return original(page, phase, **kwargs)
        with patch.object(cycle, "_fetch_page", side_effect=limited):
            result = cycle._run_historical_backfill()
        self.assertEqual((result.status, result.stop_reason), ("partial", "request_timeout_budget"))
        self.assertEqual(fetch.requested_pages, [3])
        self.assertEqual(result.committed_intervals, 0)
        cycle, fetch = self._make_unordered_gap_scan()
        cycle.coverage[-1] = CoverageInterval("dcinside-singularity", 101, 4160)
        result = cycle._run_historical_backfill()
        self.assertEqual(fetch.requested_pages, [3])
        self.assertEqual(result.committed_intervals, 0)

    def test_unverified_response_diagnostics_never_extend_coverage(self):
        settings = replace(config(), recent_first=True)
        pages = {
            1: page_html(*(row(n, "2026-07-15 20:45:00") for n in (109, 105, 107, 104))),
            2: page_html(row(103, "2026-07-15 20:45:00"), row(102, "unreadable")),
        }
        cycle = CrawlCycle(target=get_target("dcinside-singularity"), config=settings,
                           runtime=runtime(settings), fetcher=MappingFetcher(pages),
                           cycle_started_at=FIXED_NOW, mode=CYCLE_MODE_BACKFILL)
        summary = PhaseSummary("finalize_recent")
        for page in (1, 2):
            snapshot = cycle._fetch_backfill_page(page, summary, allow_unordered=True)
            self.assertFalse(snapshot.coverage_ordered)
        self.assertEqual(summary.unverified_responses, {"interior_disorder": 1, "incomplete_parse": 1})
        self.assertNotIn("unverified_responses", summary.metadata())
        self.assertNotIn("109", summary.metadata())
        self.assertEqual(cycle.coverage, [])
        self.assertEqual(cycle.coverage_absences, [])
        self.assertEqual(cycle._recent_seen_ids, {109, 105, 107, 104, 103})

    def test_recent_coverage_counts_clipped_holes_without_claiming_a_post_count(self):
        key = "dcinside-singularity"
        self.assertIsNone(recent_coverage_sample([], []))
        intervals = [CoverageInterval(key, a, b) for a, b in
                     [(12000, 12000), (7922, 11997), (1, 3), (7907, 7920)]]
        absences = [CoverageAbsence(key, v, 1, 2, v + 1, v - 1) for v in (7921, 11998, 12001)]
        self.assertEqual(recent_coverage_sample(intervals, []),
                         {"id_window": 4096, "open_gaps": 3, "unchecked_ids": 5})
        self.assertEqual(recent_coverage_sample(intervals, absences),
                         {"id_window": 4096, "open_gaps": 2, "unchecked_ids": 3})
        # 7904 is outside, 7921 and 11998 are confirmed absences, 12000 is
        # covered, and 11999 is visible twice but remains inside an open gap.
        observed = [7904, 7905, 7921, 11998, 11999, 11999, 12000, 12001]
        self.assertEqual(recent_coverage_sample(intervals, absences, observed),
                         {"id_window": 4096, "open_gaps": 2, "unchecked_ids": 3, "seen_in_gaps": 2})
        self.assertEqual(recent_coverage_sample(intervals, absences, set())["seen_in_gaps"], 0)
        self.assertEqual(recent_coverage_sample([CoverageInterval(key, 1, 3)], absences),
                         {"id_window": 3, "open_gaps": 0, "unchecked_ids": 0})

    def test_bumped_cutoff_probe_never_proves_an_end_or_a_gap(self):
        fresh = "2026-07-16 20:58:00"
        old = "2026-07-15 20:56:00"
        pages = {1: page_html(row(205, fresh), row(15, old, upvotes=7), row(204, fresh)),
                 2: page_html(row(203, fresh), row(202, fresh))}
        settings = replace(config(), recent_first=True)
        fetch = MappingFetcher(pages, last_page=2, rendered_pages={4: 2})
        client = SqliteClient()
        cycle = CrawlCycle(target=get_target("dcinside-singularity"), config=settings, runtime=runtime(settings),
                           fetcher=fetch, cycle_started_at=FIXED_NOW, mode=CYCLE_MODE_BACKFILL, client=client)
        report = cycle._run_recent_finalization()
        self.assertEqual(report.status, "partial")
        self.assertFalse(report.target_complete)
        self.assertEqual(report.committed_intervals, 0)
        self.assertEqual(cycle.coverage, [])
        self.assertEqual(cycle.coverage_absences, [])
        self.assertEqual(client.query("SELECT external_post_id FROM posts"), [{"external_post_id": "15"}])

    def test_recent_first_pauses_old_extension_without_marking_history_complete(self):
        settings = replace(config(), recent_first=True)
        cycle = CrawlCycle(target=get_target("dcinside-singularity"), config=settings, runtime=runtime(settings),
                           fetcher=MappingFetcher({}), cycle_started_at=FIXED_NOW, mode=CYCLE_MODE_BACKFILL)
        result = cycle._run_historical_backfill()
        self.assertEqual(result.stop_reason, "historical_extension_paused")
        self.assertFalse(result.target_complete)
        self.assertEqual(result.scanned_pages, 0)

    def test_late_hot_timeout_saves_validated_candidates_and_still_fails(self):
        settings = config()
        client = SqliteClient()
        def fetch(url, timeout):
            if "page=2" in url:
                raise CrawlTimeoutError("second page timeout")
            return page_html(row(105, "2026-07-16 20:59:00", upvotes=6))
        cycle = CrawlCycle(target=get_target("dcinside-singularity"), config=settings, runtime=runtime(settings),
                           fetcher=fetch, cycle_started_at=FIXED_NOW, mode=CYCLE_MODE_HOT, client=client,
                           curate_new_posts=True)
        result = cycle.run()
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["source_requests"], 3)
        self.assertEqual(client.query("SELECT external_post_id,stage FROM dc_curation_queue"),
                         [{"external_post_id": "105", "stage": "body"}])
        self.assertEqual(client.query("SELECT status FROM crawl_runs"), [{"status": "failed"}])
        self.assertEqual(client.query("SELECT * FROM coverage_intervals"), [])

    def test_ordinary_hot_run_keeps_counters_and_job_details_without_duplicate_json(self) -> None:
        normal = PhaseSummary("hot_scan", target_complete=True, stop_reason="lookback_reached",
                              scanned_pages=3, scanned_posts=84, matched_posts=8, pages=[1, 2, 3])
        self.assertEqual(normal.stored_diagnostic(), "")
        self.assertEqual(json.loads(normal.metadata())["pages"], [1, 2, 3])
        with patch("crawler.jobs.run_cycle.record_run") as save:
            recorded = type("Recorded", (), {"client": True, "target": object(), "run_started_at": "now"})()
            CrawlCycle._record_summary(recorded, normal)
            args = save.call_args.kwargs
            self.assertEqual((args["scanned_pages"], args["scanned_posts"], args["matched_posts"]), (3, 84, 8))
            self.assertEqual(args["error_message"], "")
        for changes in (dict(run_type="finalize_recent"), dict(status="partial"), dict(status="failed"),
                        dict(status="blocked"), dict(target_complete=False), dict(stop_reason="timeout"),
                        dict(committed_intervals=1), dict(confirmed_absences=1), dict(deleted_posts=1)):
            other = replace(normal, **changes)
            self.assertEqual(other.stored_diagnostic(), other.metadata(), changes)

    def test_operational_defaults_match_the_allocated_cycle_windows(self) -> None:
        settings = CycleConfig()

        self.assertEqual(settings.finalization_age_hours, 12)
        self.assertEqual(settings.block_cooldown_hours, 6)
        self.assertEqual(settings.hot_max_seconds, 7 * 60)
        self.assertEqual(settings.cycle_max_seconds - settings.hot_max_seconds, 13 * 60)
        self.assertEqual(settings.min_request_interval_seconds, 10)

    def test_cycle_config_rejects_nonpositive_request_interval(self) -> None:
        with self.assertRaises(ValueError):
            CycleConfig(min_request_interval_seconds=0)
        with self.assertRaises(ValueError):
            CycleConfig(
                hot_max_seconds=600,
                cycle_max_seconds=900,
                deep_reserved_seconds=300,
            )

    def test_dedicated_hot_accepts_one_shared_180_second_window(self) -> None:
        settings = CycleConfig(
            hot_lookback_minutes=180,
            hot_max_seconds=180,
            cycle_max_seconds=180,
            deep_reserved_seconds=0,
        )

        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=MappingFetcher(
                {1: page_html(row(1000, "2026-07-16 17:00:00"))}
            ),
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_HOT,
        )

        result = cycle.run()

        self.assertEqual(result["mode"], CYCLE_MODE_HOT)
        self.assertEqual(
            [phase["run_type"] for phase in result["phases"]],
            ["hot_scan"],
        )
        self.assertEqual(cycle.runtime.phase_request_count(BACKFILL_PHASE), 0)

    def test_hot_mode_skips_growing_historical_state_sets(self) -> None:
        client = RecordingSqliteClient()

        CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=config(),
            runtime=runtime(config()),
            client=client,
            fetcher=MappingFetcher({}),
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_HOT,
        )

        self.assertFalse(
            any("FROM coverage_intervals" in sql for sql in client.sql_queries)
        )
        self.assertFalse(
            any("FROM coverage_absences" in sql for sql in client.sql_queries)
        )

    def test_hot_mode_reloads_and_invalidates_reobserved_absence(self) -> None:
        client = RecordingSqliteClient()
        target = get_target("dcinside-singularity")
        seed_cycle = CrawlCycle(
            target=target,
            config=config(),
            runtime=runtime(config()),
            client=client,
            fetcher=MappingFetcher({}),
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_HOT,
        )
        evidence = CoverageAbsence(
            source_key=target.key,
            post_id=105,
            newer_page=1,
            older_page=2,
            newer_boundary_post_id=106,
            older_boundary_post_id=104,
        )
        seed_cycle.absence_repository.record(evidence)
        seed_cycle.absence_repository.record(
            CoverageAbsence(
                source_key=target.key,
                post_id=205,
                newer_page=1,
                older_page=2,
                newer_boundary_post_id=206,
                older_boundary_post_id=204,
            )
        )
        upsert_posts(
            client,
            target,
            [asdict(post(105, "2026-07-15T10:00:00+00:00"))],
            seed_cycle.run_started_at,
        )
        client.query(
            "UPDATE posts SET status = 'deleted' WHERE external_post_id = ?",
            ["105"],
        )

        hot_cycle = CrawlCycle(
            target=target,
            config=config(),
            runtime=runtime(config()),
            client=client,
            fetcher=MappingFetcher(
                {1: page_html(row(105, "2026-07-16 20:59:00"))}
            ),
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_HOT,
        )

        self.assertEqual(hot_cycle.coverage, [])
        self.assertEqual(hot_cycle.coverage_absences, [])
        client.sql_queries.clear()
        hot_cycle._fetch_page(1, HOT_PHASE)

        self.assertTrue(
            any(
                "FROM coverage_absences" in sql and "post_id IN" in sql
                for sql in client.sql_queries
            )
        )
        self.assertEqual(
            client.query("SELECT post_id FROM coverage_absences ORDER BY post_id"),
            [{"post_id": 205}],
        )
        self.assertEqual(
            client.query(
                "SELECT status FROM posts WHERE external_post_id = ?",
                ["105"],
            ),
            [{"status": "active"}],
        )

    def test_backfill_mode_loads_historical_coverage_state(self) -> None:
        client = RecordingSqliteClient()

        CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=config(),
            runtime=runtime(config()),
            client=client,
            fetcher=MappingFetcher({}),
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_BACKFILL,
        )

        self.assertTrue(
            any("FROM coverage_intervals" in sql for sql in client.sql_queries)
        )
        self.assertTrue(
            any("FROM coverage_absences" in sql for sql in client.sql_queries)
        )

    def test_full_and_backfill_modes_require_a_history_reservation(self) -> None:
        settings = CycleConfig(
            hot_max_seconds=180,
            cycle_max_seconds=180,
            deep_reserved_seconds=0,
        )

        with self.assertRaisesRegex(ValueError, "history reservation"):
            CrawlCycle(
                target=get_target("dcinside-singularity"),
                config=settings,
                runtime=runtime(settings),
                fetcher=MappingFetcher({}),
                cycle_started_at=FIXED_NOW,
                mode=CYCLE_MODE_BACKFILL,
            )

    def test_unknown_crawl_mode_is_rejected(self) -> None:
        settings = config()

        with self.assertRaisesRegex(ValueError, "unknown crawl mode"):
            CrawlCycle(
                target=get_target("dcinside-singularity"),
                config=settings,
                runtime=runtime(settings),
                fetcher=MappingFetcher({}),
                cycle_started_at=FIXED_NOW,
                mode="unknown",
            )

    def test_transient_fetch_is_retried_once_with_shared_request_spacing(self) -> None:
        clock = FakeClock()
        attempts = []

        def transient_fetcher(url: str, timeout_seconds: float) -> str:
            attempts.append((url, timeout_seconds, clock.monotonic()))
            if len(attempts) == 1:
                raise CrawlTransientError("temporary timeout")
            return page_html(row(100, "2026-07-16 20:00:00"))

        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=300,
            cycle_max_seconds=1500,
            min_request_interval_seconds=20,
            transient_fetch_attempts=2,
        )
        cycle_runtime = CycleRuntime(
            min_request_interval_seconds=20,
            total_seconds=1500,
            hot_seconds=300,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            fetcher=transient_fetcher,
            cycle_started_at=FIXED_NOW,
        )

        snapshot = cycle._fetch_page(1, HOT_PHASE)

        self.assertEqual([post.external_post_id for post in snapshot.posts], ["100"])
        self.assertEqual(len(attempts), 2)
        self.assertEqual([attempt[2] for attempt in attempts], [0.0, 20.0])
        self.assertEqual(cycle_runtime.request_count, 2)

    def test_transient_retry_does_not_start_inside_deadline_guard(self) -> None:
        clock = FakeClock()
        attempts = []

        def transient_fetcher(url: str, timeout_seconds: float) -> str:
            attempts.append(clock.monotonic())
            raise CrawlTransientError("temporary timeout")

        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=21,
            cycle_max_seconds=60,
            min_request_interval_seconds=20,
            deep_reserved_seconds=10,
            transient_fetch_attempts=2,
        )
        cycle_runtime = CycleRuntime(
            min_request_interval_seconds=20,
            total_seconds=60,
            hot_seconds=21,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            fetcher=transient_fetcher,
            cycle_started_at=FIXED_NOW,
        )

        with self.assertRaises(RuntimeLimitReached):
            cycle._fetch_page(1, HOT_PHASE)

        self.assertEqual(attempts, [0.0])
        self.assertEqual(cycle_runtime.request_count, 1)

    def test_exhausted_timeout_is_not_reclassified_as_runtime_limit(self) -> None:
        clock = FakeClock()
        attempts = []

        def timeout_fetcher(url: str, timeout_seconds: float) -> str:
            attempts.append(clock.monotonic())
            raise CrawlTimeoutError("temporary timeout")

        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=21,
            cycle_max_seconds=60,
            min_request_interval_seconds=20,
            deep_reserved_seconds=10,
            transient_fetch_attempts=2,
        )
        cycle_runtime = CycleRuntime(
            min_request_interval_seconds=20,
            total_seconds=60,
            hot_seconds=21,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            fetcher=timeout_fetcher,
            cycle_started_at=FIXED_NOW,
        )

        with self.assertRaises(CrawlTimeoutError):
            cycle._fetch_page(1, HOT_PHASE)

        self.assertEqual(attempts, [0.0])
        self.assertEqual(cycle_runtime.request_count, 1)

    def test_transient_fetch_retry_limit_is_bounded(self) -> None:
        attempts = []

        def failing_fetcher(url: str, timeout_seconds: float) -> str:
            attempts.append((url, timeout_seconds))
            raise CrawlTransientError("temporary timeout")

        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=300,
            cycle_max_seconds=1500,
            min_request_interval_seconds=0.001,
            transient_fetch_attempts=2,
        )
        cycle_runtime = runtime(settings)
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            fetcher=failing_fetcher,
            cycle_started_at=FIXED_NOW,
        )

        with self.assertRaises(CrawlTransientError):
            cycle._fetch_page(1, HOT_PHASE)

        self.assertEqual(len(attempts), 2)
        self.assertEqual(cycle_runtime.request_count, 2)

    def test_exhausted_timeout_fails_immediately_in_hot_and_backfill(self) -> None:
        client = SqliteClient()
        settings = config()
        attempts = []

        def timeout_fetcher(url: str, timeout_seconds: float) -> str:
            attempts.append(url)
            raise CrawlTimeoutError("temporary timeout")

        results = []
        for mode in (CYCLE_MODE_HOT, CYCLE_MODE_BACKFILL):
            result = CrawlCycle(
                target=get_target("dcinside-singularity"),
                config=settings,
                runtime=runtime(settings),
                client=client,
                fetcher=timeout_fetcher,
                cycle_started_at=FIXED_NOW,
                mode=mode,
            ).run()
            results.append(result)

        self.assertEqual(
            [(result["status"], result["error"]) for result in results],
            [
                ("failed", "temporary timeout"),
                ("failed", "temporary timeout"),
            ],
        )
        self.assertEqual(len(attempts), 4)
        self.assertEqual(
            client.query("SELECT status FROM crawl_runs ORDER BY id"),
            [{"status": "failed"}, {"status": "failed"}],
        )
        state_rows = client.query(
            "SELECT state_metadata FROM source_state WHERE source_key = ?",
            ["dcinside-singularity"],
        )
        self.assertEqual(len(state_rows), 1)
        self.assertNotIn(
            "consecutive_timeout_cycles",
            state_rows[0]["state_metadata"],
        )

    def test_http_failure_does_not_delete_without_confirmed_absence(self) -> None:
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        settings = config()

        def failing_fetcher(url: str, timeout_seconds: float) -> str:
            raise CrawlTransientError("Source returned transient HTTP 503")

        cycle = CrawlCycle(
            target=target,
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=failing_fetcher,
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_BACKFILL,
        )
        upsert_posts(
            client,
            target,
            [asdict(post(105, "2026-07-15T10:00:00+00:00"))],
            cycle.run_started_at,
        )

        result = cycle.run()

        self.assertEqual(result["status"], "failed")
        self.assertEqual(
            client.query(
                "SELECT status FROM posts WHERE source_key = ? AND external_post_id = ?",
                [target.key, "105"],
            ),
            [{"status": "active"}],
        )
        self.assertEqual(client.query("SELECT * FROM coverage_absences"), [])

    def test_live_style_adjacent_id_swap_remains_fetchable(self) -> None:
        pages = {
            1: page_html(
                row(109, "2026-07-16 20:59:09"),
                row(107, "2026-07-16 20:59:07"),
                row(108, "2026-07-16 20:59:08"),
                row(106, "2026-07-16 20:59:06"),
            )
        }
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=MappingFetcher(pages),
            cycle_started_at=FIXED_NOW,
        )

        snapshot = cycle._fetch_page(1, HOT_PHASE)

        self.assertEqual(
            [post.external_post_id for post in snapshot.posts],
            ["109", "107", "108", "106"],
        )

    def test_blank_title_post_remains_fetchable_with_valid_id_and_link(self) -> None:
        pages = {
            1: page_html(
                row(
                    109,
                    "2026-07-16 20:59:09",
                    title_markup='<em class="icon_img icon_pic"></em>&nbsp;',
                ),
                row(108, "2026-07-16 20:59:08"),
            )
        }
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=MappingFetcher(pages),
            cycle_started_at=FIXED_NOW,
        )

        snapshot = cycle._fetch_page(1, HOT_PHASE)

        self.assertEqual(
            [(post.external_post_id, post.title) for post in snapshot.posts],
            [("109", ""), ("108", "post 108")],
        )
        self.assertTrue(snapshot.coverage_ordered)

    def test_unknown_non_numeric_row_keeps_posts_but_blocks_coverage(self) -> None:
        unknown_row = """
        <tr class="ub-content" data-no="" data-type="">
          <td class="gall_num">-</td>
          <td class="gall_subject">새 보조 유형</td>
          <td class="gall_tit"><a href="/event/new-format">auxiliary</a></td>
          <td class="gall_count">-</td>
          <td class="gall_recommend">-</td>
        </tr>
        """
        pages = {
            1: page_html(
                row(110, "2026-07-16 20:59:00", upvotes=5),
                unknown_row,
                row(109, "2026-07-16 20:58:00", upvotes=5),
            )
        }
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=MappingFetcher(pages),
            cycle_started_at=FIXED_NOW,
        )

        snapshot = cycle._fetch_page(1, HOT_PHASE)

        self.assertEqual(
            [post.external_post_id for post in snapshot.posts],
            ["110", "109"],
        )
        self.assertFalse(snapshot.coverage_ordered)

    def test_malformed_numeric_row_keeps_valid_posts_but_blocks_coverage(self) -> None:
        pages = {
            1: page_html(
                row(110, "2026-07-16 20:59:00", upvotes=5),
                row(109, "", upvotes=5),
                row(108, "2026-07-16 20:58:00", upvotes=5),
            )
        }
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=MappingFetcher(pages),
            cycle_started_at=FIXED_NOW,
        )

        snapshot = cycle._fetch_page(1, HOT_PHASE)

        self.assertEqual(
            [post.external_post_id for post in snapshot.posts],
            ["110", "108"],
        )
        self.assertFalse(snapshot.coverage_ordered)

    def test_unknown_non_numeric_row_cannot_stop_hot_scan_early(self) -> None:
        unknown_row = """
        <tr class="ub-content" data-no="" data-type="">
          <td class="gall_num">-</td>
          <td class="gall_subject">새 보조 유형</td>
          <td class="gall_tit"><a href="/event/new-format">auxiliary</a></td>
        </tr>
        """
        pages = {
            1: page_html(
                row(110, "2026-07-16 20:59:00"),
                unknown_row,
                row(109, "2026-07-16 19:00:00", upvotes=5),
            ),
            2: page_html(
                row(108, "2026-07-16 19:59:00"),
                row(107, "2026-07-16 19:58:00"),
            ),
        }
        fetcher = MappingFetcher(pages)
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )

        summary = cycle._run_hot_scan()

        self.assertEqual(fetcher.requested_pages, [1, 2])
        self.assertTrue(summary.target_complete)
        self.assertEqual(summary.stop_reason, "lookback_reached")
        self.assertEqual(summary.matched_posts, 1)

    def test_site_notice_does_not_extend_hot_scan_beyond_ordered_cutoff_page(self) -> None:
        notice = """
        <tr class="ub-content">
          <td class="gall_num">-</td><td class="gall_subject"><b>공지</b></td>
          <td class="gall_tit ub-word"><a href="http://gall.dcinside.com/know/321">
            <em class="icon_img icon_notice"></em><b>안내</b>
          </a></td>
        </tr>
        """
        fetcher = MappingFetcher({
            1: page_html(notice, row(110, "2026-07-16 20:59:00", upvotes=5)),
            2: page_html(notice, row(109, "2026-07-16 19:00:00", upvotes=5)),
            3: page_html(row(108, "2026-07-16 18:00:00", upvotes=5)),
        })
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        result = cycle._run_hot_scan()
        self.assertEqual(fetcher.requested_pages, [1, 2])
        self.assertTrue(result.target_complete)
        self.assertEqual(result.scanned_posts, 2)
        self.assertEqual(result.matched_posts, 2)
        self.assertEqual(result.stop_reason, "lookback_reached")
        self.assertEqual(result.committed_intervals, 0)
        self.assertEqual(result.confirmed_absences, 0)
        self.assertEqual(result.deleted_posts, 0)

    def test_manager_bump_is_collection_safe_but_not_coverage_ordered(self) -> None:
        pages = {
            1: page_html(
                row(110, "2026-07-16 20:59:00"),
                row(90, "2026-07-16 19:00:00", upvotes=5),
                row(109, "2026-07-16 20:58:00"),
            )
        }
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=MappingFetcher(pages),
            cycle_started_at=FIXED_NOW,
        )

        snapshot = cycle._fetch_page(1, HOT_PHASE)

        self.assertFalse(snapshot.coverage_ordered)
        self.assertEqual(
            [post.external_post_id for post in snapshot.posts],
            ["110", "90", "109"],
        )

    def test_manager_bump_cannot_stop_hot_scan_early(self) -> None:
        pages = {
            1: page_html(
                row(110, "2026-07-16 20:59:00"),
                row(90, "2026-07-16 19:00:00", upvotes=5),
                row(109, "2026-07-16 20:58:00"),
            ),
            2: page_html(
                row(108, "2026-07-16 19:59:00"),
                row(107, "2026-07-16 19:58:00"),
            ),
        }
        fetcher = MappingFetcher(pages)
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )

        summary = cycle._run_hot_scan()

        self.assertEqual(fetcher.requested_pages, [1, 2])
        self.assertTrue(summary.target_complete)
        self.assertEqual(summary.stop_reason, "lookback_reached")
        self.assertEqual(summary.matched_posts, 1)

    def test_hot_stops_when_a_young_board_clamps_after_its_last_page(self) -> None:
        pages = {
            1: page_html(
                row(110, "2026-07-16 20:59:00", upvotes=5),
                row(109, "2026-07-16 20:58:00"),
            ),
            2: page_html(
                row(108, "2026-07-16 20:30:00", upvotes=5),
                row(107, "2026-07-16 20:29:00"),
            ),
        }
        fetcher = MappingFetcher(
            pages,
            rendered_pages={3: 2},
        )
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_HOT,
        )

        result = cycle.run()

        self.assertEqual(result["status"], "completed")
        self.assertEqual(fetcher.requested_pages, [1, 2, 3])
        self.assertEqual(result["phases"][0]["scanned_pages"], 2)
        self.assertEqual(result["phases"][0]["scanned_posts"], 4)
        self.assertEqual(result["phases"][0]["matched_posts"], 2)
        self.assertTrue(result["phases"][0]["target_complete"])
        self.assertEqual(result["phases"][0]["stop_reason"], "feed_exhausted")

    def test_young_board_backfill_defers_until_posts_can_be_finalized(self) -> None:
        pages = {
            1: page_html(row(110, "2026-07-16 20:59:00")),
            2: page_html(row(100, "2026-07-16 20:50:00")),
            4: page_html(row(80, "2026-07-16 20:40:00")),
            8: page_html(row(40, "2026-07-16 20:30:00")),
            11: page_html(row(1, "2026-07-16 20:20:00")),
        }
        fetcher = MappingFetcher(
            pages,
            rendered_pages={16: 11},
        )
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_BACKFILL,
        )

        result = cycle.run()

        self.assertEqual(result["status"], "completed")
        self.assertEqual(fetcher.requested_pages, [1, 2, 4, 8, 16])
        self.assertEqual(
            [phase["stop_reason"] for phase in result["phases"]],
            ["no_finalizable_posts", "deferred_no_finalizable_posts"],
        )
        self.assertTrue(result["phases"][0]["target_complete"])
        self.assertFalse(result["phases"][1]["target_complete"])
        self.assertEqual(cycle.coverage, [])
        self.assertEqual(cycle.coverage_absences, [])
        self.assertFalse(cycle.source_state.backfill_anchor_post_id)
        self.assertEqual(
            cycle.source_state.state_metadata["finalize_page_hint"],
            11,
        )

    def test_clamped_backfill_with_eligible_rows_still_fails_closed(self) -> None:
        pages = {
            1: page_html(row(110, "2026-07-16 20:59:00")),
            2: page_html(row(100, "2026-07-16 20:50:00")),
            4: page_html(row(80, "2026-07-16 20:40:00")),
            8: page_html(row(40, "2026-07-16 20:30:00")),
            11: page_html(row(1, "2026-07-15 20:00:00", upvotes=5)),
        }
        fetcher = MappingFetcher(
            pages,
            rendered_pages={16: 11},
        )
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_BACKFILL,
        )

        result = cycle.run()

        self.assertEqual(result["status"], "failed")
        self.assertIn(
            "Backfill pagination could not be safely verified",
            result["error"],
        )
        self.assertEqual(cycle.coverage, [])
        self.assertEqual(cycle.coverage_absences, [])
        self.assertFalse(cycle.source_state.backfill_anchor_post_id)

    def test_unordered_all_new_cutoff_probe_is_never_committed(self) -> None:
        pages = {
            1: page_html(
                row(110, "2026-07-16 20:59:00"),
                row(90, "2026-07-16 20:40:00"),
                row(109, "2026-07-16 20:58:00"),
            ),
            2: page_html(
                row(89, "2026-07-15 21:00:01"),
                row(88, "2026-07-15 20:59:59", upvotes=5),
            ),
        }
        fetcher = MappingFetcher(pages, last_page=2)
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )

        summary = cycle._run_recent_finalization()

        self.assertEqual(fetcher.requested_pages, [1, 2])
        self.assertTrue(summary.target_complete)
        self.assertEqual(summary.committed_intervals, 1)
        self.assertEqual(summary.stop_reason, "recent_frontier_exhausted")
        self.assertEqual(
            [(item.oldest_post_id, item.newest_post_id) for item in cycle.coverage],
            [(88, 88)],
        )

    def test_unordered_cutoff_persists_without_coverage_when_old_budget_would_not_fit(
        self,
    ) -> None:
        clock = FakeClock()
        client = SqliteClient()
        client.timeout_seconds = 10
        pages = {
            1: page_html(
                row(110, "2026-07-16 20:59:00"),
                row(90, "2026-07-15 20:59:00", upvotes=5),
                row(109, "2026-07-16 20:58:00"),
            )
        }
        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=20,
            cycle_max_seconds=100,
            min_request_interval_seconds=0.001,
            deep_reserved_seconds=30,
        )
        cycle_runtime = CycleRuntime(
            min_request_interval_seconds=0.001,
            total_seconds=100,
            hot_seconds=20,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            client=client,
            fetcher=MappingFetcher(pages),
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_BACKFILL,
        )
        clock.advance(55)
        # The removed guard reserved one lookup and one upsert timeout.
        old_timeout_query_estimate = client.timeout_seconds * 2
        time_before_history_reservation = (
            cycle_runtime.remaining_seconds() - settings.deep_reserved_seconds
        )
        self.assertGreater(
            old_timeout_query_estimate,
            time_before_history_reservation,
        )

        summary = cycle._run_recent_finalization()

        self.assertEqual(summary.status, "partial")
        self.assertEqual(summary.stop_reason, "page_order_not_coverage_safe")
        self.assertEqual(cycle.coverage, [])
        self.assertEqual(
            [item["external_post_id"] for item in client.query(
                "SELECT external_post_id FROM posts ORDER BY external_post_id"
            )],
            ["90"],
        )
        self.assertEqual(client.query("SELECT * FROM coverage_intervals"), [])
        self.assertEqual(
            cycle.source_state.state_metadata["finalize_page_hint"], 1
        )

    def test_unordered_history_page_continues_to_next_ordered_page(self) -> None:
        pages = {
            2: page_html(
                row(110, "2026-07-15 20:50:00"),
                row(90, "2026-07-15 20:40:00", upvotes=5),
                row(109, "2026-07-15 20:49:00"),
            ),
            3: page_html(
                row(89, "2026-07-15 20:30:00", upvotes=5),
                row(88, "2026-07-15 20:20:00"),
            ),
        }
        fetcher = MappingFetcher(pages, last_page=3)
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        cycle.coverage = [
            CoverageInterval("dcinside-singularity", 111, 160),
        ]

        summary = cycle._run_historical_backfill()

        self.assertEqual(summary.status, "partial")
        self.assertEqual(summary.stop_reason, "unordered_final_page_checked")
        self.assertEqual(summary.scanned_pages, 2)
        self.assertEqual(fetcher.requested_pages, [2, 3])
        self.assertEqual(
            [(item.oldest_post_id, item.newest_post_id) for item in cycle.coverage],
            [(111, 160), (88, 89)],
        )
        self.assertEqual(
            cycle.source_state.state_metadata["history_page_hint"], 2
        )
        self.assertEqual(
            cycle.source_state.state_metadata["history_order_unsafe_page"], 2
        )
        self.assertEqual(cycle.source_state.backfill_anchor_post_id, "88")

    def test_unordered_continuation_stops_on_unsafe_cutoff_suffix(self) -> None:
        pages = {
            2: page_html(
                row(110, "2026-07-15 20:50:00"),
                row(90, "2026-07-15 20:40:00", upvotes=5),
                row(109, "2026-07-15 20:49:00"),
            ),
            3: page_html(
                row(89, "2026-07-15 20:30:00", upvotes=5),
                row(88, "2026-07-16 20:20:00"),
            ),
        }
        fetcher = MappingFetcher(pages, last_page=4)
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        cycle.coverage = [
            CoverageInterval("dcinside-singularity", 111, 160),
        ]

        summary = cycle._run_historical_backfill()

        self.assertEqual(
            summary.stop_reason,
            "history_page_eligibility_not_id_suffix",
        )
        self.assertEqual(fetcher.requested_pages, [2, 3])
        self.assertEqual(
            [(item.oldest_post_id, item.newest_post_id) for item in cycle.coverage],
            [(111, 160)],
        )
        self.assertEqual(
            cycle.source_state.state_metadata["history_page_hint"], 3
        )

    def test_unordered_history_without_newer_coverage_stays_on_unsafe_page(self) -> None:
        pages = {
            1: page_html(row(160, "2026-07-16 20:59:00")),
            2: page_html(
                row(110, "2026-07-15 20:50:00"),
                row(90, "2026-07-15 20:40:00", upvotes=5),
                row(109, "2026-07-15 20:49:00"),
            ),
            3: page_html(
                row(89, "2026-07-15 20:30:00", upvotes=5),
                row(88, "2026-07-15 20:20:00"),
            ),
        }
        fetcher = MappingFetcher(pages, last_page=3)
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        cycle._fetch_page(1, HOT_PHASE)
        cycle.source_state.state_metadata["history_page_hint"] = 2

        first = cycle._run_historical_backfill()
        second = cycle._run_historical_backfill()

        self.assertEqual(first.stop_reason, "page_order_not_coverage_safe")
        self.assertEqual(second.stop_reason, "page_order_not_coverage_safe")
        self.assertEqual(fetcher.requested_pages, [1, 2, 2])
        self.assertEqual(cycle.coverage, [])
        self.assertEqual(
            cycle.source_state.state_metadata["history_page_hint"], 2
        )
        self.assertFalse(
            cycle.source_state.state_metadata.get(
                "history_frontier_exhausted", False
            )
        )

    def test_bounded_unordered_gap_is_not_mistaken_for_complete_history(self) -> None:
        pages = {
            1: page_html(row(160, "2026-07-16 20:59:00")),
            2: page_html(
                row(110, "2026-07-15 20:50:00"),
                row(90, "2026-07-15 20:40:00", upvotes=5),
                row(109, "2026-07-15 20:49:00"),
            ),
            3: page_html(
                row(89, "2026-07-15 20:30:00", upvotes=5),
                row(88, "2026-07-15 20:20:00"),
            ),
        }
        fetcher = MappingFetcher(pages, last_page=3)
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        cycle.coverage = [
            CoverageInterval("dcinside-singularity", 111, 160),
        ]
        cycle._fetch_page(1, HOT_PHASE)
        cycle.source_state.state_metadata["history_page_hint"] = 2

        first = cycle._run_historical_backfill()
        requests_before_second = len(fetcher.requested_pages)
        second = cycle._run_historical_backfill()

        self.assertEqual(
            first.stop_reason,
            "history_frontier_exhausted_with_unordered_gap",
        )
        self.assertNotEqual(second.stop_reason, "history_complete")
        self.assertGreater(len(fetcher.requested_pages), requests_before_second)
        self.assertIn(2, fetcher.requested_pages[requests_before_second:])

    def test_unordered_history_archives_rows_then_commits_ordered_page(self) -> None:
        client = SqliteClient()
        pages = {
            2: page_html(
                row(110, "2026-07-15 20:50:00"),
                row(90, "2026-07-15 20:40:00", upvotes=5),
                row(109, "2026-07-15 20:49:00"),
            ),
            3: page_html(
                row(89, "2026-07-15 20:30:00", upvotes=5),
                row(88, "2026-07-15 20:20:00"),
            ),
        }
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=MappingFetcher(pages, last_page=3),
            cycle_started_at=FIXED_NOW,
        )
        cycle.coverage = [
            CoverageInterval("dcinside-singularity", 111, 160),
        ]

        summary = cycle._run_historical_backfill()

        self.assertEqual(summary.matched_posts, 2)
        self.assertEqual(
            [item["external_post_id"] for item in client.query(
                "SELECT external_post_id FROM posts ORDER BY external_post_id"
            )],
            ["89", "90"],
        )
        self.assertEqual(
            [
                (item["oldest_post_id"], item["newest_post_id"])
                for item in client.query("SELECT * FROM coverage_intervals")
            ],
            [(88, 89)],
        )
        self.assertEqual(client.query("SELECT * FROM coverage_absences"), [])

    def test_unordered_recent_page_does_not_starve_history(self) -> None:
        pages = {
            1: page_html(
                row(110, "2026-07-16 20:59:00"),
                row(90, "2026-07-15 20:59:00"),
                row(109, "2026-07-16 20:58:00"),
            ),
            2: page_html(
                row(89, "2026-07-15 20:50:00", upvotes=5),
                row(88, "2026-07-15 20:40:00"),
            ),
        }
        fetcher = MappingFetcher(pages, last_page=2)
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )

        recent, historical = cycle._run_backfill()

        self.assertEqual(recent.status, "partial")
        self.assertEqual(recent.stop_reason, "page_order_not_coverage_safe")
        self.assertGreater(historical.scanned_pages, 0)
        self.assertTrue(historical.target_complete)
        self.assertEqual(
            [(item.oldest_post_id, item.newest_post_id) for item in cycle.coverage],
            [(88, 89)],
        )

    def test_unordered_observation_invalidates_absence_without_new_coverage(self) -> None:
        client = SqliteClient()
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=MappingFetcher(
                {
                    1: page_html(
                        row(110, "2026-07-16 20:59:00"),
                        row(90, "2026-07-16 20:40:00"),
                        row(109, "2026-07-16 20:58:00"),
                    )
                }
            ),
            cycle_started_at=FIXED_NOW,
        )
        evidence = CoverageAbsence(
            source_key="dcinside-singularity",
            post_id=90,
            newer_page=1,
            older_page=2,
            newer_boundary_post_id=91,
            older_boundary_post_id=89,
        )
        cycle.absence_repository.record(evidence)
        cycle.coverage_absences = [evidence]

        snapshot = cycle._fetch_page(1, HOT_PHASE)

        self.assertFalse(snapshot.coverage_ordered)
        self.assertEqual(cycle.coverage_absences, [])
        self.assertEqual(client.query("SELECT * FROM coverage_absences"), [])
        self.assertEqual(client.query("SELECT * FROM coverage_intervals"), [])

    def test_finalization_eligibility_must_be_an_id_suffix(self) -> None:
        cutoff = datetime(2026, 7, 15, 12, 0, 0, tzinfo=timezone.utc)
        safe = [
            post(109, "2026-07-15T12:00:01+00:00"),
            post(108, "2026-07-15T12:00:00+00:00"),
            post(107, "2026-07-15T11:59:59+00:00"),
        ]
        scattered = [
            post(109, "2026-07-15T12:00:01+00:00"),
            post(108, "2026-07-15T11:59:59+00:00"),
            post(107, "2026-07-15T12:00:02+00:00"),
            post(106, "2026-07-15T11:59:58+00:00"),
        ]
        scattered_in_dom_swap_order = [
            post(109, "2026-07-15T12:00:01+00:00"),
            post(107, "2026-07-15T12:00:02+00:00"),
            post(108, "2026-07-15T11:59:59+00:00"),
            post(106, "2026-07-15T11:59:58+00:00"),
        ]

        self.assertTrue(finalization_eligibility_is_id_suffix(safe, cutoff))
        self.assertFalse(finalization_eligibility_is_id_suffix(scattered, cutoff))
        self.assertFalse(
            finalization_eligibility_is_id_suffix(
                scattered_in_dom_swap_order, cutoff
            )
        )

    def test_scattered_cutoff_rows_are_deferred_without_coverage(self) -> None:
        pages = {
            1: page_html(
                row(109, "2026-07-15 21:00:01"),
                row(108, "2026-07-15 20:59:59"),
                row(107, "2026-07-15 21:00:02"),
                row(106, "2026-07-15 20:59:58"),
            )
        }
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=MappingFetcher(pages),
            cycle_started_at=FIXED_NOW,
        )

        summary = cycle._run_recent_finalization()

        self.assertEqual(summary.status, "partial")
        self.assertEqual(
            summary.stop_reason, "cutoff_page_eligibility_not_id_suffix"
        )
        self.assertEqual(cycle.coverage, [])

    def test_timestamp_inversion_on_same_cutoff_side_can_commit(self) -> None:
        pages = {
            1: page_html(
                row(109, "2026-07-15 20:59:50"),
                row(108, "2026-07-15 20:59:56"),
                row(107, "2026-07-15 20:59:40"),
            )
        }
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=MappingFetcher(pages),
            cycle_started_at=FIXED_NOW,
        )

        summary = cycle._run_recent_finalization()

        self.assertTrue(summary.target_complete)
        self.assertEqual(summary.committed_intervals, 1)
        self.assertEqual(
            [(item.oldest_post_id, item.newest_post_id) for item in cycle.coverage],
            [(107, 109)],
        )

    def test_historical_scattered_cutoff_writes_no_finalization_state(self) -> None:
        client = SqliteClient()
        pages = {
            2: page_html(
                row(109, "2026-07-15 21:00:01"),
                row(108, "2026-07-15 20:59:59"),
                row(107, "2026-07-15 21:00:02"),
                row(106, "2026-07-15 20:59:58"),
            )
        }
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=MappingFetcher(pages),
            cycle_started_at=FIXED_NOW,
        )

        summary = cycle._run_historical_backfill()

        self.assertEqual(summary.status, "partial")
        self.assertEqual(
            summary.stop_reason, "history_page_eligibility_not_id_suffix"
        )
        self.assertEqual(client.query("SELECT * FROM posts"), [])
        self.assertEqual(client.query("SELECT * FROM coverage_intervals"), [])
        self.assertEqual(client.query("SELECT * FROM coverage_absences"), [])

    def test_commit_api_rejects_scattered_cutoff_rows(self) -> None:
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=MappingFetcher({}),
            cycle_started_at=FIXED_NOW,
        )
        scattered = [
            post(109, "2026-07-15T12:00:01+00:00"),
            post(108, "2026-07-15T11:59:59+00:00"),
            post(107, "2026-07-15T12:00:02+00:00"),
            post(106, "2026-07-15T11:59:58+00:00"),
        ]

        with self.assertRaisesRegex(ValueError, "eligible posts to be an ID suffix"):
            cycle._commit_finalized_page(scattered)

    def test_observed_post_invalidates_persisted_absence_evidence(self) -> None:
        client = SqliteClient()
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=MappingFetcher(
                {1: page_html(row(105, "2026-07-16 20:59:00"))}
            ),
            cycle_started_at=FIXED_NOW,
        )
        evidence = CoverageAbsence(
            source_key="dcinside-singularity",
            post_id=105,
            newer_page=1,
            older_page=2,
            newer_boundary_post_id=106,
            older_boundary_post_id=104,
        )
        cycle.absence_repository.record(evidence)
        cycle.coverage_absences = [evidence]
        upsert_posts(
            client,
            cycle.target,
            [asdict(post(105, "2026-07-15T10:00:00+00:00"))],
            cycle.run_started_at,
        )
        client.query(
            "UPDATE posts SET status = 'deleted' WHERE external_post_id = ?",
            ["105"],
        )
        cycle.coverage = [
            CoverageInterval("dcinside-singularity", 104, 104),
            CoverageInterval("dcinside-singularity", 106, 106),
        ]

        cycle._fetch_page(1, HOT_PHASE)

        self.assertEqual(cycle.coverage_absences, [])
        self.assertEqual(client.query("SELECT * FROM coverage_absences"), [])
        self.assertEqual(
            client.query(
                "SELECT status FROM posts WHERE external_post_id = ?",
                ["105"],
            ),
            [{"status": "active"}],
        )
        self.assertEqual(
            select_history_target(
                normalize_effective_coverage(
                    cycle.coverage, cycle.coverage_absences
                ),
                prefer_gap=True,
            ),
            (105, "gap"),
        )

    def test_backfill_reconciles_preexisting_absence_to_deleted_status(self) -> None:
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        settings = config()
        initial_cycle = CrawlCycle(
            target=target,
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=MappingFetcher({}),
            cycle_started_at=FIXED_NOW,
        )
        upsert_posts(
            client,
            target,
            [asdict(post(105, "2026-07-15T10:00:00+00:00"))],
            initial_cycle.run_started_at,
        )
        initial_cycle.absence_repository.record(
            CoverageAbsence(
                source_key=target.key,
                post_id=105,
                newer_page=1,
                older_page=2,
                newer_boundary_post_id=106,
                older_boundary_post_id=104,
            )
        )
        reloaded_cycle = CrawlCycle(
            target=target,
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=MappingFetcher({}),
            cycle_started_at=FIXED_NOW,
        )

        self.assertEqual(reloaded_cycle._sync_confirmed_deletions(), 1)
        self.assertEqual(reloaded_cycle._sync_confirmed_deletions(), 0)
        self.assertEqual(
            client.query(
                "SELECT status FROM posts WHERE external_post_id = ?",
                ["105"],
            ),
            [{"status": "deleted"}],
        )

    def test_historical_reappearance_aborts_stale_target_selection(self) -> None:
        client = SqliteClient()
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=MappingFetcher(
                {2: page_html(row(105, "2026-07-15 20:00:00"))}
            ),
            cycle_started_at=FIXED_NOW,
        )
        evidence = CoverageAbsence(
            source_key="dcinside-singularity",
            post_id=105,
            newer_page=1,
            older_page=2,
            newer_boundary_post_id=106,
            older_boundary_post_id=104,
        )
        cycle.absence_repository.record(evidence)
        cycle.coverage_absences = [evidence]
        cycle.coverage = [
            CoverageInterval("dcinside-singularity", 104, 104),
            CoverageInterval("dcinside-singularity", 106, 106),
        ]
        cycle.source_state.state_metadata["history_page_hint"] = 2

        summary = cycle._run_historical_backfill()

        self.assertEqual(summary.status, "partial")
        self.assertEqual(summary.stop_reason, "absence_invalidated_reselect")
        self.assertFalse(summary.target_complete)
        self.assertEqual(cycle.coverage_absences, [])
        self.assertEqual(client.query("SELECT * FROM coverage_absences"), [])
        self.assertEqual(client.query("SELECT * FROM coverage_intervals"), [])

    def test_absence_delete_failure_is_fail_closed(self) -> None:
        client = FailingAbsenceDeleteClient()
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=MappingFetcher(
                {1: page_html(row(105, "2026-07-16 20:59:00"))}
            ),
            cycle_started_at=FIXED_NOW,
        )
        evidence = CoverageAbsence(
            source_key="dcinside-singularity",
            post_id=105,
            newer_page=1,
            older_page=2,
            newer_boundary_post_id=106,
            older_boundary_post_id=104,
        )
        cycle.absence_repository.record(evidence)
        cycle.coverage_absences = [evidence]

        with self.assertRaisesRegex(RuntimeError, "absence delete failure"):
            cycle._fetch_page(1, HOT_PHASE)

        self.assertEqual([item.post_id for item in cycle.coverage_absences], [105])
        self.assertEqual(
            [row["post_id"] for row in client.query("SELECT post_id FROM coverage_absences")],
            [105],
        )
        self.assertEqual(client.query("SELECT * FROM coverage_intervals"), [])

    def test_time_windows_allow_more_than_legacy_nine_requests(self) -> None:
        page_times = {
            1: "2026-07-16 20:55:00",
            2: "2026-07-16 20:30:00",
            3: "2026-07-16 19:50:00",
            4: "2026-07-16 18:00:00",
            5: "2026-07-15 21:10:00",
            6: "2026-07-15 20:50:00",
            7: "2026-07-15 20:40:00",
            8: "2026-07-15 20:30:00",
            9: "2026-07-15 20:20:00",
            10: "2026-07-15 20:10:00",
            11: "2026-07-15 20:00:00",
            12: "2026-07-15 19:50:00",
        }
        pages = {
            page: page_html(row(2000 - page, created_at))
            for page, created_at in page_times.items()
        }
        fetcher = MappingFetcher(pages, last_page=12)
        settings = config()
        cycle_runtime = runtime(settings)

        result = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        ).run()

        phases = {item["run_type"]: item for item in result["phases"]}
        self.assertEqual(phases["hot_scan"]["pages"], [1, 2, 3])
        self.assertEqual(
            phases["finalize_recent"]["pages"],
            [1, 2, 4, 8, 6, 5, 7, 8, 9, 10, 11, 12],
        )
        self.assertEqual(phases["backfill_history"]["pages"], [])
        self.assertEqual(
            phases["finalize_recent"]["stop_reason"],
            "recent_frontier_exhausted",
        )
        self.assertEqual(
            phases["backfill_history"]["stop_reason"],
            "history_complete",
        )
        self.assertGreater(cycle_runtime.request_count, 9)

    def test_recent_finalization_can_finish_without_redundant_history_requests(
        self,
    ) -> None:
        pages = {
            1: page_html(
                row(1000, "2026-07-16 20:55:00"),
                row(999, "2026-07-16 20:30:00"),
            ),
            2: page_html(
                row(998, "2026-07-15 19:50:00", upvotes=5),
                row(997, "2026-07-15 19:40:00"),
            ),
            3: page_html(
                row(996, "2026-07-15 19:30:00", upvotes=5),
                row(995, "2026-07-15 19:20:00"),
            ),
        }
        fetcher = MappingFetcher(pages, last_page=3)
        settings = config()
        cycle_runtime = runtime(settings)
        result = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        ).run()

        self.assertIn(result["status"], {"completed", "partial"})
        phases = {item["run_type"]: item for item in result["phases"]}
        self.assertEqual(phases["hot_scan"]["pages"], [1, 2])
        self.assertGreater(phases["finalize_recent"]["scanned_pages"], 0)
        self.assertEqual(phases["backfill_history"]["scanned_pages"], 0)
        self.assertEqual(
            phases["backfill_history"]["stop_reason"], "history_complete"
        )
        self.assertGreaterEqual(cycle_runtime.request_count, 4)

    def test_block_in_hot_scan_stops_the_complete_cycle(self) -> None:
        fetcher = MappingFetcher(
            {1: page_html(row(1000, "2026-07-16 20:55:00"))},
            blocked_page=1,
        )
        settings = config()
        cycle_runtime = runtime(settings)
        result = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        ).run()

        self.assertEqual(result["status"], "blocked")
        self.assertEqual(cycle_runtime.request_count, 1)
        self.assertEqual(fetcher.requested_pages, [1])

    def test_active_block_cooldown_starts_no_source_request(self) -> None:
        fetcher = MappingFetcher(
            {1: page_html(row(1000, "2026-07-16 20:55:00"))}
        )
        settings = config()
        cycle_runtime = runtime(settings)
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        cycle.source_state.blocked_until = "2026-07-17T12:00:00+00:00"

        result = cycle.run()

        self.assertEqual(result["status"], "cooldown")
        self.assertEqual(cycle_runtime.request_count, 0)
        self.assertEqual(fetcher.requested_pages, [])

    def test_operator_retry_clears_old_block_only_after_success(self) -> None:
        for scenario in ("success", "blocked", "write_failure"):
            with self.subTest(scenario=scenario):
                client = FailingPostClient() if scenario == "write_failure" else SqliteClient()
                settings = config()
                target = get_target("dcinside-singularity")
                initial = CrawlCycle(
                    target=target, config=settings, runtime=runtime(settings),
                    client=client, mode=CYCLE_MODE_HOT, cycle_started_at=FIXED_NOW,
                )
                old_block = "2026-07-16T11:00:00Z"
                with patch("crawler.jobs.run_cycle.utc_now", return_value=old_block), patch(
                    "crawler.jobs.scan_new_posts.utc_now", return_value=old_block
                ):
                    initial._record_block("HTTP 403", [])
                fetcher = MappingFetcher(
                    {1: page_html(row(1000, "2026-07-16 19:55:00", upvotes=5))},
                    blocked_page=1 if scenario == "blocked" else None,
                    last_page=1,
                )
                retry = CrawlCycle(
                    target=target, config=settings, runtime=runtime(settings),
                    client=client, mode=CYCLE_MODE_HOT, cycle_started_at=FIXED_NOW,
                    fetcher=fetcher, retry_source_block=True,
                )
                with patch("crawler.jobs.run_cycle.utc_now", return_value="2026-07-16T12:00:01Z"), patch(
                    "crawler.jobs.scan_new_posts.utc_now", return_value="2026-07-16T12:00:01Z"
                ):
                    result = retry.run()
                self.assertEqual(fetcher.requested_pages, [1])
                if scenario == "success":
                    self.assertIn(result["status"], {"completed", "partial"})
                    self.assertEqual(len(client.query("SELECT id FROM posts")), 1)
                    self.assertEqual(retry.source_state.blocked_until, "")
                else:
                    self.assertEqual(result["status"], "blocked" if scenario == "blocked" else "failed")
                    self.assertNotIn("block_retry_succeeded_at", retry.source_state.state_metadata)
                follow = CrawlCycle(
                    target=target, config=settings, runtime=runtime(settings),
                    client=client, mode=CYCLE_MODE_HOT,
                    cycle_started_at=datetime(2026, 7, 16, 12, 15, tzinfo=timezone.utc),
                    fetcher=MappingFetcher({1: page_html(row(1000, "2026-07-16 19:55:00", upvotes=5))}, last_page=1),
                )
                self.assertEqual(follow.run()["status"] == "cooldown", scenario != "success")
                if scenario == "success":
                    # A later block must not be suppressed by the old retry receipt.
                    with patch("crawler.jobs.run_cycle.utc_now", return_value="2026-07-16T12:16:00Z"), patch(
                        "crawler.jobs.scan_new_posts.utc_now", return_value="2026-07-16T12:16:00Z"
                    ):
                        follow._record_block("new HTTP 403", [])
                    client.query("UPDATE source_state SET blocked_until = ''")
                    next_cycle = CrawlCycle(
                        target=target, config=settings, runtime=runtime(settings),
                        client=client, mode=CYCLE_MODE_HOT,
                        cycle_started_at=datetime(2026, 7, 16, 12, 30, tzinfo=timezone.utc),
                        fetcher=MappingFetcher({}),
                    )
                    self.assertEqual(next_cycle.run()["status"], "cooldown")

    def test_exact_24_hour_boundary_is_eligible(self) -> None:
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=MappingFetcher({}),
            cycle_started_at=FIXED_NOW,
        )
        eligible = cycle._eligible_posts(
            [
                post(3, "2026-07-15T12:00:01+00:00"),
                post(2, "2026-07-15T12:00:00+00:00"),
                post(1, "2026-07-15T11:59:59+00:00"),
            ]
        )
        self.assertEqual([item.external_post_id for item in eligible], ["2", "1"])

    def test_archive_is_written_before_coverage_and_only_for_matches(self) -> None:
        client = SqliteClient()
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=MappingFetcher({}),
            cycle_started_at=FIXED_NOW,
        )
        cycle._commit_finalized_page(
            [
                post(100, "2026-07-15T10:00:00+00:00", upvotes=5),
                post(99, "2026-07-15T09:59:00+00:00", upvotes=0),
            ]
        )

        posts = client.query("SELECT external_post_id FROM posts ORDER BY external_post_id")
        coverage = client.query(
            "SELECT oldest_post_id, newest_post_id FROM coverage_intervals"
        )
        self.assertEqual(posts, [{"external_post_id": "100"}])
        self.assertEqual(coverage, [{"oldest_post_id": 99, "newest_post_id": 100}])

    def test_failed_archive_write_does_not_advance_coverage(self) -> None:
        client = FailingPostClient()
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=MappingFetcher({}),
            cycle_started_at=FIXED_NOW,
        )

        with self.assertRaisesRegex(RuntimeError, "injected post write failure"):
            cycle._commit_finalized_page(
                [post(100, "2026-07-15T10:00:00+00:00", upvotes=5)]
            )

        coverage = client.query("SELECT * FROM coverage_intervals")
        self.assertEqual(coverage, [])

    def test_history_target_always_prefers_the_newest_gap(self) -> None:
        intervals = [
            CoverageInterval("dcinside-singularity", 900, 950),
            CoverageInterval("dcinside-singularity", 800, 850),
        ]

        self.assertEqual(select_history_target(intervals, prefer_gap=True), (899, "gap"))
        self.assertEqual(
            select_history_target(intervals, prefer_gap=False),
            (899, "gap"),
        )
        self.assertEqual(
            select_history_target(
                [
                    CoverageInterval("dcinside-singularity", 100, 110),
                    CoverageInterval("dcinside-singularity", 1, 50),
                ],
                prefer_gap=False,
            ),
            (99, "gap"),
        )

    def test_history_rejoins_then_jumps_to_the_next_newest_gap(self) -> None:
        pages = {
            2: page_html(
                row(99, "2026-07-15 10:00:00"),
                row(91, "2026-07-15 09:50:00"),
            ),
            3: page_html(
                row(79, "2026-07-15 09:40:00"),
                row(71, "2026-07-15 09:30:00"),
            ),
        }
        fetcher = MappingFetcher(pages)
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        cycle.coverage = [
            CoverageInterval("dcinside-singularity", 100, 110),
            CoverageInterval("dcinside-singularity", 80, 90),
            CoverageInterval("dcinside-singularity", 1, 70),
        ]
        cycle.source_state.state_metadata["history_page_hint"] = 2
        cycle.source_state.state_metadata["history_target_mode"] = "frontier"
        cycle.source_state.state_metadata["history_gap_cursor"] = 99

        summary = cycle._run_historical_backfill()

        self.assertEqual(fetcher.requested_pages, [2, 3])
        self.assertEqual(summary.stop_reason, "history_complete")
        self.assertTrue(summary.target_complete)
        self.assertEqual(summary.committed_intervals, 2)
        self.assertNotIn("history_target_mode", cycle.source_state.state_metadata)
        self.assertNotIn("history_gap_cursor", cycle.source_state.state_metadata)
        self.assertEqual(
            [(item.oldest_post_id, item.newest_post_id) for item in cycle.coverage],
            [(1, 110)],
        )

    def test_separate_page_ranges_do_not_false_bridge_an_id_gap(self) -> None:
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=MappingFetcher({}),
            cycle_started_at=FIXED_NOW,
        )
        cycle._commit_finalized_page(
            [
                post(100, "2026-07-15T10:00:00+00:00"),
                post(95, "2026-07-15T09:55:00+00:00"),
            ]
        )
        cycle._commit_finalized_page(
            [
                post(90, "2026-07-15T09:50:00+00:00"),
                post(85, "2026-07-15T09:45:00+00:00"),
            ]
        )

        self.assertEqual(
            sorted((item.oldest_post_id, item.newest_post_id) for item in cycle.coverage),
            [(85, 90), (95, 100)],
        )

    def test_final_check_updates_an_existing_post_even_below_threshold(self) -> None:
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        settings = config()
        CrawlCycle(
            target=target,
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=MappingFetcher({}),
            cycle_started_at=FIXED_NOW,
        )
        initial = post(100, "2026-07-15T10:00:00+00:00", upvotes=5)
        upsert_posts(client, target, [initial.__dict__], FIXED_NOW.isoformat())
        final = post(100, "2026-07-15T10:00:00+00:00", upvotes=0)

        update_finalized_posts(
            client,
            target,
            [final.__dict__],
            "2026-07-16T12:00:00+00:00",
        )

        rows = client.query(
            "SELECT external_post_id, upvotes, qualifies_by FROM posts"
        )
        self.assertEqual(
            rows,
            [{"external_post_id": "100", "upvotes": 0, "qualifies_by": "none"}],
        )

    def test_stale_cutoff_hint_uses_bounded_search_without_oscillation(self) -> None:
        pages = {
            1: page_html(row(1100, "2026-07-16 20:00:00")),
            3: page_html(
                row(1000, "2026-07-16 01:00:00"),
                row(999, "2026-07-15 19:00:00"),
            ),
            5: page_html(row(900, "2026-07-15 18:00:00")),
            7: page_html(row(800, "2026-07-15 17:00:00")),
            8: page_html(row(700, "2026-07-15 16:00:00")),
        }
        fetcher = MappingFetcher(pages)
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        cycle.source_state.state_metadata["finalize_page_hint"] = 8
        cycle.coverage = [
            CoverageInterval("dcinside-singularity", 900, 998),
        ]

        summary = cycle._run_recent_finalization()

        self.assertEqual(fetcher.requested_pages, [8, 7, 5, 1, 3])
        self.assertTrue(summary.target_complete)
        self.assertEqual(summary.stop_reason, "recent_coverage_rejoined")
        self.assertEqual(
            [(item.oldest_post_id, item.newest_post_id) for item in cycle.coverage],
            [(900, 999)],
        )

    def test_backfill_mode_probes_fresh_head_before_using_saved_cutoff_hint(self) -> None:
        pages = {
            1: page_html(row(1100, "2026-07-16 20:00:00")),
            8: page_html(
                row(800, "2026-07-15 22:00:00"),
                row(799, "2026-07-15 20:00:00"),
            ),
        }
        fetcher = MappingFetcher(pages, last_page=8)
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_BACKFILL,
        )
        cycle.source_state.state_metadata["finalize_page_hint"] = 8

        summary = cycle._run_recent_finalization()

        self.assertEqual(fetcher.requested_pages, [1, 8])
        self.assertEqual(cycle.observed_head_last_page, 8)
        self.assertEqual(summary.scanned_pages, 2)
        self.assertTrue(summary.target_complete)

    def test_backfill_mode_does_not_use_the_hot_request_lane(self) -> None:
        pages = {
            1: page_html(row(1100, "2026-07-16 20:00:00")),
            2: page_html(
                row(800, "2026-07-15 22:00:00"),
                row(799, "2026-07-15 20:00:00"),
            ),
        }
        fetcher = MappingFetcher(pages, last_page=2)
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_BACKFILL,
        )

        result = cycle.run()

        self.assertEqual(result["mode"], CYCLE_MODE_BACKFILL)
        self.assertEqual(
            [phase["run_type"] for phase in result["phases"]],
            ["finalize_recent", "backfill_history"],
        )
        self.assertEqual(cycle.runtime.phase_request_count(HOT_PHASE), 0)

    def test_cutoff_between_pages_returns_cached_older_snapshot(self) -> None:
        pages = {
            1: page_html(row(1100, "2026-07-16 20:00:00")),
            2: page_html(row(1000, "2026-07-15 19:00:00")),
        }
        fetcher = MappingFetcher(pages, last_page=2)
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        cycle.source_state.state_metadata["finalize_page_hint"] = 2

        summary = cycle._run_recent_finalization()

        self.assertEqual(fetcher.requested_pages, [2, 1])
        self.assertTrue(summary.target_complete)
        self.assertEqual(summary.stop_reason, "recent_frontier_exhausted")
        self.assertEqual(
            [(item.oldest_post_id, item.newest_post_id) for item in cycle.coverage],
            [(1000, 1000)],
        )

    def test_recent_finalization_scans_until_it_rejoins_saved_coverage(self) -> None:
        pages = {
            1: page_html(
                row(110, "2026-07-15 21:00:01"),
                row(109, "2026-07-15 20:59:59"),
            ),
            2: page_html(
                row(108, "2026-07-15 20:50:00"),
                row(105, "2026-07-15 20:40:00"),
            ),
            3: page_html(row(99, "2026-07-15 20:30:00")),
        }
        fetcher = MappingFetcher(pages, last_page=3)
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        cycle.coverage = [
            CoverageInterval("dcinside-singularity", 100, 105),
        ]

        summary = cycle._run_recent_finalization()

        self.assertEqual(fetcher.requested_pages, [1, 2])
        self.assertEqual(summary.stop_reason, "recent_coverage_rejoined")
        self.assertTrue(summary.target_complete)
        self.assertEqual(summary.committed_intervals, 2)
        self.assertEqual(
            [(item.oldest_post_id, item.newest_post_id) for item in cycle.coverage],
            [(100, 109)],
        )

    def test_missing_history_target_uses_older_page_without_false_bridge(self) -> None:
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        pages = {
            1: page_html(
                row(110, "2026-07-15 10:00:00"),
                row(100, "2026-07-15 09:50:00"),
            ),
            2: page_html(
                row(98, "2026-07-15 09:40:00"),
                row(90, "2026-07-15 09:30:00"),
            ),
        }
        fetcher = MappingFetcher(pages)
        settings = config()
        cycle = CrawlCycle(
            target=target,
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        upsert_posts(
            client,
            target,
            [asdict(post(99, "2026-07-15T09:45:00+00:00"))],
            cycle.run_started_at,
        )
        cycle.coverage = [
            CoverageInterval("dcinside-singularity", 100, 110),
            CoverageInterval("dcinside-singularity", 70, 80),
        ]
        cycle.source_state.state_metadata["history_page_hint"] = 1

        summary = cycle._run_historical_backfill()

        self.assertEqual(fetcher.requested_pages, [1, 2, 1])
        self.assertTrue(summary.target_complete)
        self.assertEqual(
            sorted((item.oldest_post_id, item.newest_post_id) for item in cycle.coverage),
            [(70, 80), (90, 98), (100, 110)],
        )
        self.assertEqual([item.post_id for item in cycle.coverage_absences], [99])
        self.assertEqual(summary.confirmed_absences, 1)
        self.assertEqual(summary.deleted_posts, 1)
        self.assertEqual(
            client.query(
                "SELECT status FROM posts WHERE external_post_id = ?",
                ["99"],
            ),
            [{"status": "deleted"}],
        )
        self.assertEqual(summary.stop_reason, "verified_absence_recorded")
        self.assertEqual(
            select_history_target(
                normalize_effective_coverage(
                    cycle.coverage,
                    cycle.coverage_absences,
                ),
                prefer_gap=True,
                after_gap_id=99,
            ),
            (89, "gap"),
        )

    def test_missing_history_target_requires_newer_then_older_fetch_order(self) -> None:
        pages = {
            1: page_html(
                row(110, "2026-07-15 10:00:00"),
                row(100, "2026-07-15 09:50:00"),
            ),
            2: page_html(
                row(98, "2026-07-15 09:40:00"),
                row(90, "2026-07-15 09:30:00"),
            ),
        }
        fetcher = MappingFetcher(pages)
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        cycle.coverage = [
            CoverageInterval("dcinside-singularity", 100, 110),
            CoverageInterval("dcinside-singularity", 70, 80),
        ]
        cycle.source_state.state_metadata["history_page_hint"] = 2

        summary = cycle._run_historical_backfill()

        self.assertEqual(fetcher.requested_pages, [2, 1])
        self.assertEqual(cycle.coverage_absences, [])
        self.assertFalse(summary.target_complete)
        self.assertEqual(summary.stop_reason, "absence_evidence_needs_recheck")
        self.assertEqual(cycle.source_state.state_metadata["history_page_hint"], 1)

    def test_absence_recheck_deadline_keeps_gap_open(self) -> None:
        pages = {
            1: page_html(
                row(110, "2026-07-15 10:00:00"),
                row(100, "2026-07-15 09:50:00"),
            ),
            2: page_html(
                row(98, "2026-07-15 09:40:00"),
                row(90, "2026-07-15 09:30:00"),
            ),
        }
        clock = FakeClock()
        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=5,
            cycle_max_seconds=61,
            min_request_interval_seconds=0.001,
            deep_reserved_seconds=5,
        )
        cycle_runtime = CycleRuntime(
            min_request_interval_seconds=0.001,
            total_seconds=61,
            hot_seconds=5,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        fetcher = TimedFetcher(pages, clock)
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        cycle.coverage = [
            CoverageInterval("dcinside-singularity", 100, 110),
            CoverageInterval("dcinside-singularity", 70, 80),
        ]
        cycle.source_state.state_metadata["history_page_hint"] = 1

        summary = cycle._run_historical_backfill()

        self.assertEqual(fetcher.requested_pages, [1, 2])
        self.assertEqual(summary.status, "partial")
        self.assertEqual(summary.stop_reason, "request_timeout_budget")
        self.assertEqual(cycle.coverage_absences, [])
        self.assertEqual(cycle.source_state.state_metadata["history_page_hint"], 1)

    def test_deletion_shift_cannot_be_misclassified_as_an_absence(self) -> None:
        responses = {
            1: [
                page_html(
                    row(110, "2026-07-15 10:00:00"),
                    row(100, "2026-07-15 09:50:00"),
                ),
                # Post 110 disappears between requests. Live post 99 moves
                # from page 2 into the already-read page 1.
                page_html(
                    row(100, "2026-07-15 09:50:00"),
                    row(99, "2026-07-15 09:45:00"),
                ),
            ],
            2: [
                page_html(
                    row(98, "2026-07-15 09:40:00"),
                    row(90, "2026-07-15 09:30:00"),
                )
            ],
        }
        request_counts = {1: 0, 2: 0}
        requested_pages = []

        def shifting_fetcher(url: str, timeout_seconds: float) -> str:
            match = re.search(r"[?&]page=(\d+)", url)
            page = int(match.group(1)) if match else 1
            requested_pages.append(page)
            index = min(request_counts[page], len(responses[page]) - 1)
            request_counts[page] += 1
            return responses[page][index] + pagination_html(page, 100000)

        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=shifting_fetcher,
            cycle_started_at=FIXED_NOW,
        )
        cycle.coverage = [
            CoverageInterval("dcinside-singularity", 100, 110),
            CoverageInterval("dcinside-singularity", 70, 80),
        ]
        cycle.source_state.state_metadata["history_page_hint"] = 1

        summary = cycle._run_historical_backfill()

        self.assertEqual(requested_pages, [1, 2, 1])
        self.assertEqual(cycle.coverage_absences, [])
        self.assertFalse(summary.target_complete)
        self.assertEqual(summary.stop_reason, "absence_evidence_needs_recheck")
        self.assertEqual(cycle.source_state.state_metadata["history_page_hint"], 1)

    def test_absence_write_failure_never_creates_effective_coverage(self) -> None:
        pages = {
            1: page_html(
                row(110, "2026-07-15 10:00:00"),
                row(100, "2026-07-15 09:50:00"),
            ),
            2: page_html(
                row(98, "2026-07-15 09:40:00"),
                row(90, "2026-07-15 09:30:00"),
            ),
        }
        client = FailingAbsenceClient()
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=MappingFetcher(pages),
            cycle_started_at=FIXED_NOW,
        )
        upsert_posts(
            client,
            cycle.target,
            [asdict(post(99, "2026-07-15T09:45:00+00:00"))],
            cycle.run_started_at,
        )
        cycle.coverage = [
            CoverageInterval("dcinside-singularity", 100, 110),
            CoverageInterval("dcinside-singularity", 70, 80),
        ]
        cycle.source_state.state_metadata["history_page_hint"] = 1

        with self.assertRaisesRegex(RuntimeError, "absence write failure"):
            cycle._run_historical_backfill()

        self.assertEqual(cycle.coverage_absences, [])
        self.assertEqual(client.query("SELECT * FROM coverage_absences"), [])
        self.assertEqual(
            client.query(
                "SELECT status FROM posts WHERE external_post_id = ?",
                ["99"],
            ),
            [{"status": "active"}],
        )
        self.assertEqual(
            select_history_target(
                normalize_effective_coverage(
                    cycle.coverage,
                    cycle.coverage_absences,
                ),
                prefer_gap=True,
            ),
            (99, "gap"),
        )

    def test_confirmed_absence_closes_final_gap_without_more_requests(self) -> None:
        fetcher = MappingFetcher({})
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        cycle.coverage = [
            CoverageInterval("dcinside-singularity", 1, 98),
            CoverageInterval("dcinside-singularity", 100, 110),
        ]
        cycle.coverage_absences = [
            CoverageAbsence(
                source_key="dcinside-singularity",
                post_id=99,
                newer_page=1,
                older_page=2,
                newer_boundary_post_id=100,
                older_boundary_post_id=98,
            )
        ]
        cycle.source_state.state_metadata["history_frontier_exhausted"] = True

        summary = cycle._run_historical_backfill()

        self.assertTrue(summary.target_complete)
        self.assertEqual(summary.stop_reason, "history_complete")
        self.assertEqual(fetcher.requested_pages, [])

    def test_cutoff_search_deadline_persists_next_probe(self) -> None:
        pages = {
            page: page_html(row(2000 - page, "2026-07-16 01:00:00"))
            for page in (1, 2, 4, 8, 16)
        }
        clock = FakeClock()
        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=20,
            cycle_max_seconds=180,
            min_request_interval_seconds=0.001,
            deep_reserved_seconds=30,
        )
        cycle_runtime = CycleRuntime(
            min_request_interval_seconds=0.001,
            total_seconds=180,
            hot_seconds=20,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        fetcher = TimedFetcher(pages, clock)
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )

        summary = cycle._run_recent_finalization()

        self.assertEqual(fetcher.requested_pages, [1, 2, 4, 8, 16])
        self.assertEqual(summary.stop_reason, "deep_time_reservation")
        self.assertEqual(cycle.source_state.state_metadata["finalize_page_hint"], 32)

    def test_bootstrap_deadline_advances_history_hint(self) -> None:
        clock = FakeClock()
        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=5,
            cycle_max_seconds=31,
            min_request_interval_seconds=0.001,
            deep_reserved_seconds=5,
        )
        cycle_runtime = CycleRuntime(
            min_request_interval_seconds=0.001,
            total_seconds=31,
            hot_seconds=5,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        fetcher = TimedFetcher(
            {2: page_html(row(1000, "2026-07-16 01:00:00"))},
            clock,
        )
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        cycle.source_state.state_metadata["finalize_page_hint"] = 1

        summary = cycle._run_historical_backfill()

        self.assertEqual(fetcher.requested_pages, [2])
        self.assertFalse(summary.target_complete)
        self.assertEqual(summary.status, "partial")
        self.assertEqual(summary.stop_reason, "request_timeout_budget")
        self.assertEqual(cycle.source_state.state_metadata["history_page_hint"], 3)

    def test_recent_request_stops_at_history_reservation_but_commits_response(
        self,
    ) -> None:
        clock = FakeClock()
        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=20,
            cycle_max_seconds=100,
            min_request_interval_seconds=0.001,
            deep_reserved_seconds=30,
        )
        cycle_runtime = CycleRuntime(
            min_request_interval_seconds=0.001,
            total_seconds=100,
            hot_seconds=20,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        fetcher = TimedFetcher(
            {1: page_html(row(1000, "2026-07-15 19:00:00"))},
            clock,
        )
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        clock.advance(65)

        summary = cycle._run_recent_finalization()

        self.assertEqual(fetcher.timeouts, [5.0])
        self.assertEqual(summary.stop_reason, "deep_time_reservation")
        self.assertFalse(summary.target_complete)
        self.assertEqual(cycle_runtime.remaining_seconds(), 30.0)
        self.assertEqual(
            [(item.oldest_post_id, item.newest_post_id) for item in cycle.coverage],
            [(1000, 1000)],
        )

    def test_reserved_window_guard_does_not_count_unstarted_request(self) -> None:
        clock = FakeClock()
        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=20,
            cycle_max_seconds=100,
            min_request_interval_seconds=20,
            deep_reserved_seconds=30,
        )
        cycle_runtime = CycleRuntime(
            min_request_interval_seconds=20,
            total_seconds=100,
            hot_seconds=20,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        fetcher = MappingFetcher(
            {1: page_html(row(1000, "2026-07-15 19:00:00"))}
        )
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        clock.advance(49)
        cycle_runtime.acquire_request(BACKFILL_PHASE)
        cycle_runtime.complete_request()

        summary = cycle._run_recent_finalization()

        self.assertEqual(summary.status, "partial")
        self.assertEqual(summary.stop_reason, "deep_time_reservation")
        self.assertEqual(cycle_runtime.request_count, 1)
        self.assertEqual(fetcher.requested_pages, [])

    def test_backfill_rejects_clamped_page_before_coverage_can_advance(self) -> None:
        fetcher = MappingFetcher(
            {2: page_html(row(1000, "2026-07-15 10:00:00"))},
            rendered_pages={2: 1},
        )
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )

        with self.assertRaisesRegex(
            CrawlSourceError,
            "Backfill pagination could not be safely verified",
        ):
            cycle._fetch_page(2, BACKFILL_PHASE)

        self.assertEqual(cycle.coverage, [])

    def test_hot_page_remains_usable_without_navigation_evidence(self) -> None:
        fetcher = MappingFetcher(
            {1: page_html(row(1000, "2026-07-16 20:00:00"))},
            include_navigation=False,
        )
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )

        snapshot = cycle._fetch_page(1, HOT_PHASE)

        self.assertEqual([post.external_post_id for post in snapshot.posts], ["1000"])
        self.assertFalse(snapshot.navigation_valid)

    def test_history_exhaustion_accepts_fresh_final_page_when_head_estimate_differs(self) -> None:
        fetcher = MappingFetcher(
            {
                1: page_html(row(100, "2026-07-16 20:00:00")),
                2: page_html(row(90, "2026-07-15 10:00:00")),
            },
            last_page=2,
            last_pages={1: 3, 2: 2},
        )
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )

        cycle._fetch_page(1, HOT_PHASE)
        cycle.source_state.state_metadata["finalize_page_hint"] = 1
        first = cycle._run_historical_backfill()
        request_count = cycle.runtime.request_count
        second = cycle._run_historical_backfill()

        self.assertEqual(first.stop_reason, "history_frontier_exhausted")
        self.assertTrue(
            cycle.source_state.state_metadata["history_frontier_exhausted"]
        )
        self.assertEqual(cycle.source_state.state_metadata["history_last_page"], 2)
        self.assertEqual(second.stop_reason, "history_complete")
        self.assertEqual(cycle.runtime.request_count, request_count)
        self.assertEqual(fetcher.requested_pages, [1, 2])

    def test_head_without_end_link_cannot_prove_history_exhaustion(self) -> None:
        page_one_navigation = (
            '<div class="bottom_paging_box"><em>1</em>'
            '<a class="page_next" '
            'href="/mgallery/board/lists/?id=thesingularity&amp;page=2">'
            'next</a></div>'
        )
        fetcher = MappingFetcher(
            {
                1: page_html(row(100, "2026-07-16 20:00:00"))
                + page_one_navigation,
                2: page_html(row(90, "2026-07-15 10:00:00"))
                + pagination_html(2, 2),
            },
            include_navigation=False,
        )
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )

        head = cycle._fetch_page(1, HOT_PHASE)
        final = cycle._fetch_page(2, BACKFILL_PHASE)
        committed = cycle._commit_finalized_page(final.posts)

        self.assertTrue(head.navigation_valid)
        self.assertIsNone(cycle.observed_head_last_page)
        self.assertIsNotNone(committed)
        self.assertFalse(cycle._mark_history_frontier_exhausted(final, committed))

    def test_final_page_can_restore_a_lost_exhaustion_marker(self) -> None:
        pages = {
            1: page_html(row(110, "2026-07-16 20:00:00")),
            2: page_html(
                row(98, "2026-07-15 10:00:00"),
                row(50, "2026-07-15 09:00:00"),
            ),
        }
        fetcher = MappingFetcher(pages, last_page=2)
        settings = config()
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            fetcher=fetcher,
            cycle_started_at=FIXED_NOW,
        )
        cycle.coverage = [
            CoverageInterval("dcinside-singularity", 50, 98),
        ]
        cycle.source_state.state_metadata["history_page_hint"] = 2

        cycle._fetch_page(1, HOT_PHASE)
        summary = cycle._run_historical_backfill()

        self.assertEqual(fetcher.requested_pages, [1, 2])
        self.assertEqual(summary.stop_reason, "history_frontier_exhausted")
        self.assertTrue(
            cycle.source_state.state_metadata["history_frontier_exhausted"]
        )

    def test_full_hot_persists_collected_rows_when_old_estimate_would_not_fit(
        self,
    ) -> None:
        clock = FakeClock()
        client = SqliteClient()
        client.timeout_seconds = 10
        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=60,
            cycle_max_seconds=100,
            min_request_interval_seconds=0.001,
            deep_reserved_seconds=30,
        )
        cycle_runtime = CycleRuntime(
            min_request_interval_seconds=0.001,
            total_seconds=100,
            hot_seconds=60,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            client=client,
            fetcher=MappingFetcher(
                {1: page_html(row(1000, "2026-07-16 20:00:00", upvotes=5))}
            ),
            cycle_started_at=FIXED_NOW,
        )
        clock.advance(55)
        # The removed full-mode guard reserved one upsert and one run write.
        old_timeout_query_estimate = client.timeout_seconds * 2
        time_before_history_reservation = (
            cycle_runtime.remaining_seconds() - settings.deep_reserved_seconds
        )
        self.assertGreater(
            old_timeout_query_estimate,
            time_before_history_reservation,
        )

        summary = cycle._run_hot_scan()

        self.assertEqual(summary.status, "completed")
        self.assertEqual(summary.stop_reason, "lookback_reached")
        self.assertEqual(
            client.query("SELECT external_post_id FROM posts"),
            [{"external_post_id": "1000"}],
        )
        self.assertEqual(len(client.query("SELECT id FROM crawl_runs")), 1)

    def test_dedicated_hot_persistence_does_not_reserve_backfill_time(self) -> None:
        clock = FakeClock()
        client = SqliteClient()
        client.timeout_seconds = 10
        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=60,
            cycle_max_seconds=100,
            min_request_interval_seconds=0.001,
            deep_reserved_seconds=30,
        )
        cycle_runtime = CycleRuntime(
            min_request_interval_seconds=0.001,
            total_seconds=100,
            hot_seconds=60,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            client=client,
            fetcher=MappingFetcher(
                {1: page_html(row(1000, "2026-07-16 20:00:00", upvotes=5))}
            ),
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_HOT,
        )
        clock.advance(55)

        summary = cycle._run_hot_scan()

        self.assertEqual(summary.status, "completed")
        self.assertEqual(summary.stop_reason, "lookback_reached")
        self.assertEqual(
            client.query("SELECT external_post_id FROM posts"),
            [{"external_post_id": "1000"}],
        )
        self.assertEqual(len(client.query("SELECT id FROM crawl_runs")), 1)

    def test_dedicated_hot_attempts_writes_when_preflight_cannot_fit(self) -> None:
        clock = FakeClock()
        client = SqliteClient()
        client.timeout_seconds = 10
        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=20,
            cycle_max_seconds=20,
            min_request_interval_seconds=0.001,
            deep_reserved_seconds=0,
        )
        cycle_runtime = CycleRuntime(
            min_request_interval_seconds=0.001,
            total_seconds=20,
            hot_seconds=20,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        candidate_count = 29
        qualifying_rows = [
            row(1000 - index, "2026-07-16 20:00:00", upvotes=5)
            for index in range(candidate_count)
        ]
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            client=client,
            fetcher=MappingFetcher({1: page_html(*qualifying_rows)}),
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_HOT,
        )

        # Five post batches plus the crawl-run write could not fit in 20 seconds.
        old_timeout_query_estimate = client.timeout_seconds * 6
        self.assertGreater(
            old_timeout_query_estimate,
            cycle_runtime.remaining_seconds(),
        )

        summary = cycle._run_hot_scan()

        self.assertEqual(summary.status, "completed")
        self.assertEqual(summary.stop_reason, "lookback_reached")
        self.assertEqual(summary.hot_persisted_posts, candidate_count)
        self.assertEqual(len(client.query("SELECT id FROM posts")), candidate_count)
        self.assertEqual(len(client.query("SELECT id FROM crawl_runs")), 1)

    def test_dedicated_hot_persists_all_candidates_after_source_deadline(self) -> None:
        clock = FakeClock()
        client = SqliteClient()
        candidate_count = 29
        candidate_rows = [
            row(
                3000 - index,
                "2026-07-16 20:30:00",
                upvotes=5,
            )
            for index in range(candidate_count)
        ]
        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=20,
            cycle_max_seconds=20,
            min_request_interval_seconds=0.001,
            deep_reserved_seconds=0,
        )
        cycle_runtime = CycleRuntime(
            min_request_interval_seconds=0.001,
            total_seconds=20,
            hot_seconds=20,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            client=client,
            fetcher=TimedFetcher({1: page_html(*candidate_rows)}, clock),
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_HOT,
        )

        summary = cycle._run_hot_scan()

        self.assertEqual(summary.status, "partial")
        self.assertEqual(summary.stop_reason, "request_timeout_budget")
        self.assertEqual(summary.matched_posts, candidate_count)
        self.assertEqual(summary.hot_persisted_posts, candidate_count)
        self.assertEqual(len(client.query("SELECT id FROM posts")), candidate_count)
        self.assertEqual(len(client.query("SELECT id FROM crawl_runs")), 1)

    def test_dedicated_hot_reports_successful_batches_before_later_failure(
        self,
    ) -> None:
        client = FailingSecondPostBatchClient()
        minutes = [(index * 7) % 15 for index in range(15)]
        candidate_rows = [
            row(
                4000 - index,
                f"2026-07-16 20:{minute:02}:00",
                upvotes=5,
            )
            for index, minute in enumerate(minutes)
        ]
        expected_first_batch = {
            str(4000 - index)
            for index, _minute in sorted(
                enumerate(minutes),
                key=lambda item: (item[1], 4000 - item[0]),
                reverse=True,
            )[:7]
        }
        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=180,
            cycle_max_seconds=180,
            min_request_interval_seconds=0.001,
            deep_reserved_seconds=0,
        )
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=MappingFetcher({1: page_html(*candidate_rows)}),
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_HOT,
        )

        result = cycle.run()

        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["phases"][0]["hot_persisted_posts"], 7)
        persisted_ids = {
            item["external_post_id"]
            for item in client.query("SELECT external_post_id FROM posts")
        }
        self.assertEqual(persisted_ids, expected_first_batch)
        self.assertEqual(
            client.query("SELECT status, run_type FROM crawl_runs"),
            [{"status": "failed", "run_type": "crawl_cycle"}],
        )

    def test_full_cycle_keeps_scan_order_when_later_hot_batch_fails(self) -> None:
        client = FailingSecondPostBatchClient()
        minutes = [(index * 7) % 15 for index in range(15)]
        candidate_rows = [
            row(
                5000 - index,
                f"2026-07-16 20:{minute:02}:00",
                upvotes=5,
            )
            for index, minute in enumerate(minutes)
        ]
        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=180,
            cycle_max_seconds=240,
            min_request_interval_seconds=0.001,
            deep_reserved_seconds=30,
        )
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=MappingFetcher({1: page_html(*candidate_rows)}),
            cycle_started_at=FIXED_NOW,
        )

        result = cycle.run()

        self.assertEqual(result["status"], "failed")
        self.assertIsNone(result["phases"][0]["hot_persisted_posts"])
        persisted_ids = {
            item["external_post_id"]
            for item in client.query("SELECT external_post_id FROM posts")
        }
        self.assertEqual(
            persisted_ids,
            {str(post_id) for post_id in range(5000, 4993, -1)},
        )

    def test_dedicated_hot_post_write_failure_is_not_a_green_partial(self) -> None:
        client = FailingPostClient()
        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=180,
            cycle_max_seconds=180,
            min_request_interval_seconds=0.001,
            deep_reserved_seconds=0,
        )
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=MappingFetcher(
                {1: page_html(row(1000, "2026-07-16 20:00:00", upvotes=5))}
            ),
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_HOT,
        )

        result = cycle.run()

        self.assertEqual(result["status"], "failed")
        self.assertTrue(status_requires_failure_exit(result["status"]))
        self.assertEqual(client.query("SELECT * FROM posts"), [])
        self.assertEqual(
            client.query("SELECT status, run_type FROM crawl_runs"),
            [{"status": "failed", "run_type": "crawl_cycle"}],
        )

    def test_recent_finalization_persists_when_old_budget_would_not_fit(
        self,
    ) -> None:
        clock = FakeClock()
        client = SqliteClient()
        client.timeout_seconds = 10
        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=20,
            cycle_max_seconds=100,
            min_request_interval_seconds=0.001,
            deep_reserved_seconds=30,
        )
        cycle_runtime = CycleRuntime(
            min_request_interval_seconds=0.001,
            total_seconds=100,
            hot_seconds=20,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            client=client,
            fetcher=MappingFetcher(
                {1: page_html(row(1000, "2026-07-15 10:00:00", upvotes=5))},
                last_page=1,
            ),
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_BACKFILL,
        )
        clock.advance(55)
        # The removed guard reserved lookup, upsert, and coverage timeouts.
        old_timeout_query_estimate = client.timeout_seconds * 3
        time_before_history_reservation = (
            cycle_runtime.remaining_seconds() - settings.deep_reserved_seconds
        )
        self.assertGreater(
            old_timeout_query_estimate,
            time_before_history_reservation,
        )

        summary = cycle._run_recent_finalization()

        self.assertEqual(summary.status, "completed")
        self.assertEqual(summary.stop_reason, "recent_frontier_exhausted")
        self.assertEqual(summary.committed_intervals, 1)
        self.assertEqual(
            client.query("SELECT external_post_id FROM posts"),
            [{"external_post_id": "1000"}],
        )
        self.assertEqual(
            client.query(
                "SELECT oldest_post_id, newest_post_id FROM coverage_intervals"
            ),
            [{"oldest_post_id": 1000, "newest_post_id": 1000}],
        )

    def test_history_persists_when_old_budget_would_not_fit(
        self,
    ) -> None:
        clock = FakeClock()
        client = SqliteClient()
        client.timeout_seconds = 10
        settings = CycleConfig(
            finalization_age_hours=24,
            hot_lookback_minutes=60,
            hot_max_seconds=20,
            cycle_max_seconds=100,
            min_request_interval_seconds=0.001,
            deep_reserved_seconds=30,
        )
        cycle_runtime = CycleRuntime(
            min_request_interval_seconds=0.001,
            total_seconds=100,
            hot_seconds=20,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        cycle = CrawlCycle(
            target=get_target("dcinside-singularity"),
            config=settings,
            runtime=cycle_runtime,
            client=client,
            fetcher=MappingFetcher(
                {
                    1: page_html(row(1100, "2026-07-16 20:00:00")),
                    2: page_html(
                        row(1000, "2026-07-15 10:00:00", upvotes=5)
                    ),
                },
                last_page=2,
            ),
            cycle_started_at=FIXED_NOW,
            mode=CYCLE_MODE_BACKFILL,
        )
        cycle._fetch_page(1, HOT_PHASE)
        clock.advance(75)
        # The removed guard reserved lookup, upsert, and coverage timeouts.
        old_timeout_query_estimate = client.timeout_seconds * 3
        self.assertGreater(
            old_timeout_query_estimate,
            cycle_runtime.remaining_seconds(),
        )

        summary = cycle._run_historical_backfill()

        self.assertEqual(summary.status, "completed")
        self.assertEqual(summary.stop_reason, "history_frontier_exhausted")
        self.assertEqual(cycle.source_state.state_metadata["history_page_hint"], 2)
        self.assertEqual(
            [(item.oldest_post_id, item.newest_post_id) for item in cycle.coverage],
            [(1000, 1000)],
        )
        self.assertEqual(
            client.query(
                "SELECT oldest_post_id, newest_post_id FROM coverage_intervals"
            ),
            [{"oldest_post_id": 1000, "newest_post_id": 1000}],
        )
        self.assertEqual(
            client.query("SELECT external_post_id FROM posts"),
            [{"external_post_id": "1000"}],
        )

    def test_block_cooldown_uses_detection_time_and_run_log_fallback(self) -> None:
        client = SqliteClient()
        settings = config()
        target = get_target("dcinside-singularity")
        first = CrawlCycle(
            target=target,
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=MappingFetcher({}),
            cycle_started_at=FIXED_NOW,
        )
        detected_at = "2026-07-16T12:20:00+00:00"
        with patch("crawler.jobs.run_cycle.utc_now", return_value=detected_at), patch(
            "crawler.jobs.scan_new_posts.utc_now",
            return_value=detected_at,
        ):
            first._record_block("HTTP 429", [])

        self.assertEqual(
            first.source_state.blocked_until,
            "2026-07-16T18:20:00Z",
        )

        # Simulate a source_state cooldown write that was unavailable while
        # the blocked crawl_runs record did persist.
        client.query(
            "UPDATE source_state SET blocked_until = '' WHERE source_key = ?",
            [target.key],
        )
        second_fetcher = MappingFetcher(
            {1: page_html(row(1000, "2026-07-16 20:00:00"))}
        )
        second = CrawlCycle(
            target=target,
            config=settings,
            runtime=runtime(settings),
            client=client,
            fetcher=second_fetcher,
            cycle_started_at=datetime(2026, 7, 16, 12, 30, tzinfo=timezone.utc),
        )

        result = second.run()

        self.assertEqual(result["status"], "cooldown")
        self.assertEqual(second_fetcher.requested_pages, [])


if __name__ == "__main__":
    unittest.main()
