from __future__ import annotations

import html
import sqlite3
import unittest
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch
from urllib import error
from urllib.parse import parse_qs, urlparse

from crawler.fmkorea_browser import FmkoreaBrowserConfig
from crawler.jobs.run_fmkorea_cycle import (
    CYCLE_MODE_BACKFILL,
    CYCLE_MODE_HOT,
    FmkoreaCycle,
    FmkoreaRetryBudget,
    run_fmkorea_target,
)
from crawler.jobs.scan_new_posts import CrawlBlockedError, CrawlTransientError, upsert_source
from crawler.runtime import CycleRuntime
from crawler.state import get_source_state, save_source_state
from crawler.targets import TargetBoard, get_target


NOW = datetime(2026, 7, 21, 15, 39, tzinfo=timezone.utc)


def search_row(
    document_id: int,
    *,
    date: str = "2026.07.22 00:20",
    upvotes: int = 0,
    comments: int = 0,
) -> str:
    return (
        '<li class="li li_best2_pop0 li_best2_hotdeal0 li_best2_politics0">'
        '<span class="category">축구</span>'
        '<h3 class="title">'
        f'<a href="/{document_id}"><span class="ellipsis-target">'
        f"뮌헨 {document_id}</span></a></h3>"
        '<a class="pc_voted_count" '
        f'href="/index.php?document_srl={document_id}">'
        f'<span class="count">{upvotes}</span></a>'
        f'<span class="comment_count">[{comments}]</span>'
        f'<span class="regdate">{date}</span>'
        "</li>"
    )


def board_row(
    document_id: int,
    *,
    upvotes: int,
    comments: int,
    date: str = "00:20",
) -> str:
    return (
        f'<tr data-document-srl="{document_id}">'
        '<td class="cate">바이에른</td>'
        '<td class="title">'
        f'<a class="hx" href="/{document_id}">글 {document_id}</a>'
        f'<a class="replyNum">[{comments}]</a></td>'
        f'<td class="time">{date}</td>'
        '<td class="m_no">9,999</td>'
        f'<td class="m_no m_no_voted">{upvotes}</td>'
        "</tr>"
    )


def pagination(target: TargetBoard, current: int, last: int) -> str:
    links = []
    for page in range(1, last + 1):
        if page == current:
            links.append(f"<strong>{page}</strong>")
        else:
            links.append(
                f'<a href="{html.escape(target.page_url(page), quote=True)}">'
                f"{page}</a>"
            )
    return '<div class="pagination">' + "".join(links) + "</div>"


def search_page(
    target: TargetBoard,
    page: int,
    last: int,
    *rows: str,
) -> str:
    return "<ul>" + "".join(rows) + "</ul>" + pagination(target, page, last)


def board_page(
    target: TargetBoard,
    page: int,
    last: int,
    *rows: str,
) -> str:
    return (
        "<table><tbody>"
        + "".join(rows)
        + "</tbody></table>"
        + pagination(target, page, last)
    )


class MappingFetcher:
    def __init__(self, pages: dict[int, str]) -> None:
        self.pages = pages
        self.urls: list[str] = []

    def __call__(self, url: str, timeout_seconds: float) -> str:
        self.urls.append(url)
        page = int(parse_qs(urlparse(url).query).get("page", ["1"])[0])
        return self.pages[page]

    @property
    def requested_pages(self) -> list[int]:
        return [
            int(parse_qs(urlparse(url).query).get("page", ["1"])[0])
            for url in self.urls
        ]


class SqliteClient:
    def __init__(self) -> None:
        self.connection = sqlite3.connect(":memory:")
        self.connection.row_factory = sqlite3.Row
        schema = Path("cloudflare/schema.sql").read_text(encoding="utf-8")
        self.connection.executescript(schema)
        self.timeout_seconds = 1

    def query(self, sql: str, params=None):
        cursor = self.connection.execute(sql, params or [])
        self.connection.commit()
        if cursor.description is None:
            return []
        return [dict(row) for row in cursor.fetchall()]


class FakeClock:
    def __init__(self) -> None:
        self.value = 0.0

    def monotonic(self) -> float:
        return self.value

    def sleep(self, seconds: float) -> None:
        self.value += seconds

    def advance(self, seconds: float) -> None:
        self.value += seconds


class AdvancingFetcher(MappingFetcher):
    def __init__(self, pages: dict[int, str], clock: FakeClock) -> None:
        super().__init__(pages)
        self.clock = clock

    def __call__(self, url: str, timeout_seconds: float) -> str:
        result = super().__call__(url, timeout_seconds)
        self.clock.advance(2.5)
        return result


def target_with_limits(
    key: str,
    *,
    hot_pages: int = 3,
    backfill_pages: int = 3,
) -> TargetBoard:
    return replace(
        get_target(key),
        hot_max_pages=hot_pages,
        backfill_max_pages=backfill_pages,
        request_interval_seconds=0.001,
    )


def seed_hint(client: SqliteClient, target: TargetBoard, page: int) -> None:
    timestamp = NOW.isoformat()
    upsert_source(client, target, timestamp)
    state = get_source_state(client, target.key)
    assert state is not None
    state.backfill_page_hint = page
    save_source_state(client, state)


class FmkoreaHotCycleTests(unittest.TestCase):
    def test_standalone_target_owns_a_chrome_session(self) -> None:
        target = target_with_limits("fmkorea-best-munich-search", hot_pages=1)
        config = FmkoreaBrowserConfig(Path("profile"), Path("chrome"))
        with patch.object(FmkoreaBrowserConfig, "from_env", return_value=config), \
                patch("crawler.fmkorea_browser.FmkoreaChromeSession") as factory:
            session = factory.return_value.__enter__.return_value
            session.return_value = search_page(target, 1, 1, search_row(99))
            result = run_fmkorea_target(target, CYCLE_MODE_HOT, now=NOW)
        factory.assert_called_once_with(config)
        session.assert_called_once()
        self.assertEqual(session.call_args.args[0], target.page_url(1))
        self.assertEqual(result["phase"]["scanned_posts"], 1)
        factory.return_value.__exit__.assert_called_once()

    def test_transient_retry_still_waits_the_full_source_interval(self) -> None:
        target = replace(
            get_target("fmkorea-best-munich-search"),
            hot_max_pages=1,
        )
        clock = FakeClock()
        runtime = CycleRuntime(
            min_request_interval_seconds=15,
            total_seconds=60,
            hot_seconds=60,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        attempts = []

        def transient_then_success(url: str, timeout_seconds: float) -> str:
            attempts.append(clock.monotonic())
            if len(attempts) == 1:
                clock.advance(2.5)
                raise CrawlTransientError("synthetic transport failure")
            return search_page(target, 1, 1, search_row(99))

        result = FmkoreaCycle(
            target=target,
            mode=CYCLE_MODE_HOT,
            fetcher=transient_then_success,
            now=NOW,
            runtime=runtime,
        ).run()

        self.assertEqual(result["status"], "completed")
        self.assertEqual(attempts, [0.0, 17.5])

    def test_search_uses_special_first_url_then_index_pages_and_collects_all(self) -> None:
        target = target_with_limits(
            "fmkorea-best-munich-search",
            hot_pages=3,
        )
        fetcher = MappingFetcher(
            {
                1: search_page(target, 1, 2, search_row(101)),
                2: search_page(
                    target,
                    2,
                    2,
                    search_row(100, date="2026.07.20"),
                ),
            }
        )

        result = run_fmkorea_target(
            target,
            CYCLE_MODE_HOT,
            fetcher=fetcher,
            now=NOW,
        )

        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["phase"]["matched_posts"], 2)
        self.assertEqual(fetcher.requested_pages, [1, 2])
        self.assertIn("/search.php?", fetcher.urls[0])
        self.assertIn("/index.php?", fetcher.urls[1])

    def test_bayern_board_applies_weighted_threshold(self) -> None:
        target = target_with_limits("fmkorea-bayern-board", hot_pages=1)
        fetcher = MappingFetcher(
            {
                1: board_page(
                    target,
                    1,
                    1,
                    board_row(201, upvotes=12, comments=10),
                    board_row(200, upvotes=12, comments=9),
                )
            }
        )

        result = run_fmkorea_target(
            target,
            CYCLE_MODE_HOT,
            fetcher=fetcher,
            now=NOW,
        )

        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["phase"]["matched_posts"], 1)

    def test_hot_persists_safe_page_before_time_budget_stops_next_fetch(self) -> None:
        target = target_with_limits(
            "fmkorea-best-munich-search",
            hot_pages=3,
        )
        client = SqliteClient()
        clock = FakeClock()
        runtime = CycleRuntime(
            min_request_interval_seconds=0.001,
            total_seconds=3,
            hot_seconds=3,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
        )
        fetcher = AdvancingFetcher(
            {1: search_page(target, 1, 3, search_row(301))},
            clock,
        )

        result = FmkoreaCycle(
            target=target,
            mode=CYCLE_MODE_HOT,
            client=client,
            fetcher=fetcher,
            now=NOW,
            runtime=runtime,
        ).run()

        self.assertEqual(result["status"], "partial")
        self.assertEqual(result["phase"]["stop_reason"], "request_timeout_budget")
        self.assertEqual(result["hot_cutoff"],
                         (NOW - timedelta(minutes=target.hot_lookback_minutes)).strftime("%Y-%m-%dT%H:%M:%SZ"))
        self.assertEqual(result["phase"]["persisted_posts"], 1)
        self.assertEqual(
            client.query("SELECT external_post_id FROM posts"),
            [{"external_post_id": "301"}],
        )


class FmkoreaBackfillCycleTests(unittest.TestCase):
    def test_backfill_overlaps_saved_hint_and_advances_only_safe_pages(self) -> None:
        target = target_with_limits(
            "fmkorea-best-munich-search",
            backfill_pages=2,
        )
        client = SqliteClient()
        seed_hint(client, target, 4)
        fetcher = MappingFetcher(
            {
                3: search_page(target, 3, 5, search_row(403)),
                4: search_page(target, 4, 5, search_row(404)),
            }
        )

        result = run_fmkorea_target(
            target,
            CYCLE_MODE_BACKFILL,
            client=client,
            fetcher=fetcher,
            now=NOW,
        )

        state = get_source_state(client, target.key)
        assert state is not None
        self.assertEqual(result["status"], "partial")
        self.assertEqual(fetcher.requested_pages, [3, 4])
        self.assertEqual(state.backfill_page_hint, 5)

    def test_rendered_page_mismatch_fails_without_advancing_hint(self) -> None:
        target = target_with_limits(
            "fmkorea-best-munich-search",
            backfill_pages=1,
        )
        client = SqliteClient()
        seed_hint(client, target, 4)
        fetcher = MappingFetcher(
            {3: search_page(target, 2, 5, search_row(503))}
        )

        result = run_fmkorea_target(
            target,
            CYCLE_MODE_BACKFILL,
            client=client,
            fetcher=fetcher,
            now=NOW,
        )

        state = get_source_state(client, target.key)
        assert state is not None
        self.assertEqual(result["status"], "failed")
        self.assertEqual(state.backfill_page_hint, 4)
        self.assertEqual(client.query("SELECT id FROM posts"), [])

    def test_verified_last_page_starts_a_fresh_pass_next_backfill(self) -> None:
        target = target_with_limits(
            "fmkorea-best-munich-search",
            backfill_pages=3,
        )
        client = SqliteClient()
        fetcher = MappingFetcher(
            {
                1: search_page(target, 1, 2, search_row(601)),
                2: search_page(target, 2, 2, search_row(602)),
            }
        )

        first = run_fmkorea_target(
            target,
            CYCLE_MODE_BACKFILL,
            client=client,
            fetcher=fetcher,
            now=NOW,
        )
        # The former tail row may shift onto the new head between passes.  It
        # must not be mistaken for a repeated-page response from one pass.
        second_fetcher = MappingFetcher(
            {1: search_page(target, 1, 1, search_row(602))}
        )
        second = run_fmkorea_target(
            target,
            CYCLE_MODE_BACKFILL,
            client=client,
            fetcher=second_fetcher,
            now=NOW,
        )

        state = get_source_state(client, target.key)
        assert state is not None
        self.assertEqual(first["status"], "completed")
        self.assertTrue(state.state_metadata["backfill_complete"])
        self.assertEqual(second["status"], "completed")
        self.assertEqual(second_fetcher.requested_pages, [1])
        self.assertEqual(state.backfill_page_hint, 1)

    def test_repeated_row_fingerprint_does_not_advance_second_page(self) -> None:
        target = target_with_limits(
            "fmkorea-best-munich-search",
            backfill_pages=2,
        )
        client = SqliteClient()
        fetcher = MappingFetcher(
            {
                1: search_page(target, 1, 3, search_row(701)),
                2: search_page(target, 2, 3, search_row(701)),
            }
        )

        result = run_fmkorea_target(
            target,
            CYCLE_MODE_BACKFILL,
            client=client,
            fetcher=fetcher,
            now=NOW,
        )

        state = get_source_state(client, target.key)
        assert state is not None
        self.assertEqual(result["status"], "failed")
        self.assertEqual(state.backfill_page_hint, 2)

    def test_browser_block_propagates_retry_after_to_sibling_feeds(self):
        from crawler.jobs.run_all_sources import run_all_targets

        client = SqliteClient()
        targets = [get_target(key) for key in ("fmkorea-best-munich-search", "fmkorea-bayern-board")]
        calls = []
        evidence = {"http_status": 430, "retry_after_seconds": 28800}

        def blocked(url, timeout_seconds):
            calls.append(url)
            raise CrawlBlockedError("HTTP 430", block_response=evidence)

        def runner(target, mode, client):
            return run_fmkorea_target(target, mode, client=client, fetcher=blocked)

        result = run_all_targets(mode=CYCLE_MODE_HOT, targets=targets, client=client, runner=runner)
        self.assertEqual(calls, [targets[0].page_url(1)])
        self.assertEqual(result["results"][0]["block_response"], {**evidence, "page": 1})
        for target in targets:
            state = get_source_state(client, target.key)
            self.assertEqual(datetime.fromisoformat(state.blocked_until) -
                             datetime.fromisoformat(state.last_blocked_at), timedelta(hours=8))

    def test_inline_retry_recovers_once_across_feeds(self):
        for delay in (0, 300):
            clock = FakeClock()
            budget = FmkoreaRetryBudget()
            calls = []
            first = get_target("fmkorea-best-munich-search")
            second = get_target("fmkorea-best-bayern-search")

            def fetch(url, timeout):
                calls.append((url, clock.value))
                if len(calls) == 2:
                    return search_page(first, 1, 1, search_row(99))
                response = {"http_status": 430}
                if delay:
                    response.update(challenge=True, fm_wait_page=True, retry_after_seconds=delay)
                raise CrawlBlockedError("waiting", block_response=response)

            def run(target):
                runtime = CycleRuntime(min_request_interval_seconds=10, total_seconds=180,
                                       hot_seconds=180, monotonic=clock.monotonic, sleep=clock.sleep)
                return FmkoreaCycle(target=target, mode=CYCLE_MODE_HOT, fetcher=fetch, now=NOW,
                                    runtime=runtime, retry_budget=budget).run()

            result = run(first)
            self.assertEqual(result["phase"]["scanned_posts"], 1)
            self.assertEqual(result["source_requests"], 2)
            self.assertEqual(result["block_retry"]["outcome"], "recovered")
            self.assertNotIn("block_response", result)
            self.assertEqual(calls, [(first.page_url(1), 0), (first.page_url(1), max(delay, 10))])
            other = run(second)
            self.assertEqual(other["status"], "blocked")
            self.assertEqual(other["source_requests"], 1)
            self.assertNotIn("block_retry", other)

    def test_repeated_430_shares_one_hour_guard_after_retry(self):
        from crawler.jobs.run_all_sources import run_all_targets
        from crawler.jobs.run_fmkorea_sources import iter_local_fmkorea_targets

        client = SqliteClient()
        targets = iter_local_fmkorea_targets()
        clock = FakeClock()
        attempts = []
        when = datetime.now(timezone.utc).replace(microsecond=0)

        def blocked(url, timeout_seconds):
            attempts.append(url)
            raise error.HTTPError(url, 430, "waiting", {"Retry-After": "300"}, None)

        def runner(target, mode, client):
            runtime = CycleRuntime(min_request_interval_seconds=10, total_seconds=180,
                                   hot_seconds=180, monotonic=clock.monotonic, sleep=clock.sleep)
            return FmkoreaCycle(target=target, mode=mode, client=client, fetcher=blocked,
                                now=when, runtime=runtime).run()

        result = run_all_targets(mode=CYCLE_MODE_HOT, targets=targets, client=client, runner=runner)
        self.assertEqual(attempts, [targets[0].page_url(1)] * 2)
        self.assertEqual(clock.value, 300)
        self.assertEqual(result["results"][0]["block_retry"]["outcome"], "blocked")
        for target in targets:
            state = get_source_state(client, target.key)
            until = datetime.fromisoformat(state.blocked_until)
            self.assertEqual(until - datetime.fromisoformat(state.last_blocked_at), timedelta(hours=1))
        when = until - timedelta(seconds=1)
        waiting = run_all_targets(mode=CYCLE_MODE_HOT, targets=targets, client=client, runner=runner)
        self.assertTrue(all(row["status"] == "cooldown" for row in waiting["results"]))
        self.assertEqual(len(attempts), 2)

    def test_inline_retry_does_not_chain_transient_attempts(self):
        target = target_with_limits("fmkorea-best-munich-search")
        client = SqliteClient()
        calls = []

        def fetch(url, timeout):
            calls.append(url)
            if len(calls) == 1:
                raise CrawlBlockedError("waiting", block_response={"http_status": 429})
            raise CrawlTransientError("unavailable")

        result = run_fmkorea_target(target, CYCLE_MODE_HOT, client=client, fetcher=fetch, now=NOW)
        self.assertEqual(len(calls), 2)
        self.assertEqual(result["status"], "blocked")
        self.assertEqual(result["block_retry"]["outcome"], "failed")

    def test_no_inline_retry_for_verification_unauthorized_or_long_wait(self):
        target = get_target("fmkorea-best-munich-search")
        for code, challenge, delay in [(430, True, 300), (403, False, 0), (401, False, 0),
                                       (430, False, 301), (430, False, 28800)]:
            client = SqliteClient()

            def blocked(url, timeout_seconds):
                raise CrawlBlockedError("blocked", block_response={
                    "http_status": code, "challenge": challenge, "retry_after_seconds": delay,
                })

            result = run_fmkorea_target(target, CYCLE_MODE_HOT, client=client, fetcher=blocked, now=NOW)
            self.assertEqual(result["source_requests"], 1)
            self.assertNotIn("block_retry", result)
            state = get_source_state(client, target.key)
            self.assertEqual(datetime.fromisoformat(state.blocked_until) -
                             datetime.fromisoformat(state.last_blocked_at), timedelta(seconds=max(3600, delay)))

    def test_http_block_statuses_stop_once_and_set_cooldown(self) -> None:
        for status in (403, 429, 430):
            with self.subTest(status=status):
                target = target_with_limits(
                    "fmkorea-bayern-board",
                    backfill_pages=1,
                )
                client = SqliteClient()
                calls = 0

                def blocked(url: str, timeout_seconds: float) -> str:
                    nonlocal calls
                    calls += 1
                    raise error.HTTPError(url, status, "blocked", {}, None)

                result = run_fmkorea_target(
                    target,
                    CYCLE_MODE_BACKFILL,
                    client=client,
                    fetcher=blocked,
                    now=NOW,
                )

                state = get_source_state(client, target.key)
                assert state is not None
                self.assertEqual(result["status"], "blocked")
                self.assertEqual(calls, 1)
                self.assertIn(f"HTTP {status}", state.last_block_reason)
                self.assertGreater(
                    datetime.fromisoformat(state.blocked_until),
                    NOW,
                )


if __name__ == "__main__":
    unittest.main()
