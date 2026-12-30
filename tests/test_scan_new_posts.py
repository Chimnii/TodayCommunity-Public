from __future__ import annotations

import http.client
import io
import sqlite3
import socket
import unittest
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch
from urllib import error

from crawler.parsers.dcinside import DcinsidePost
from crawler.post_fields import (
    compact_post_url, expand_post_fields, expand_post_key, expand_post_time, expand_post_url,
    observation_sql, post_time_key, stored_post_key,
)
from crawler.jobs.scan_new_posts import (
    CrawlBlockedError,
    CrawlTimeoutError,
    CrawlTransientError,
    EXISTING_POST_IDS_PER_QUERY,
    POSTS_PER_UPSERT,
    detect_blocked_html,
    existing_post_lookup_query_count,
    fetch_html,
    mark_posts_deleted,
    post_upsert_query_count,
    scan_target,
    update_finalized_posts,
    upsert_posts,
    upsert_source,
)
from crawler.state import ensure_source_state
from crawler.targets import get_target


class RecordingClient:
    def __init__(self) -> None:
        self.calls = []

    def query(self, sql, params=None):
        self.calls.append((sql, list(params or [])))
        return []


class BatchRecordingClient:
    def __init__(self) -> None:
        self.batches = []
        self.batch_labels = []
        self._usage_labels = []

    @contextmanager
    def usage_label(self, label):
        self._usage_labels.append(label)
        try:
            yield
        finally:
            self._usage_labels.pop()

    def batch(self, statements):
        batch = [(sql, list(params or [])) for sql, params in statements]
        self.batches.append(batch)
        active = self._usage_labels[-1] if self._usage_labels else None
        self.batch_labels.append(tuple(active for _ in batch))
        return [{"success": True, "results": []} for _ in batch]

    def batch_with_labels(self, statements, labels):
        batch = [(sql, list(params or [])) for sql, params in statements]
        self.batches.append(batch)
        self.batch_labels.append(tuple(labels))
        return [{"success": True, "results": []} for _ in batch]

    def query(self, sql, params=None):
        return []


class SqliteClient:
    def __init__(self) -> None:
        schema_path = Path(__file__).resolve().parents[1] / "cloudflare" / "schema.sql"
        self.connection = sqlite3.connect(":memory:")
        self.connection.executescript(schema_path.read_text(encoding="utf-8"))

    def query(self, sql, params=None):
        cursor = self.connection.execute(sql, list(params or []))
        if cursor.description is None:
            self.connection.commit()
            return []
        columns = [item[0] for item in cursor.description]
        return [dict(zip(columns, row)) for row in cursor.fetchall()]

    def batch(self, statements):
        results = []
        with self.connection:
            for sql, params in statements:
                cursor = self.connection.execute(sql, list(params or []))
                if cursor.description is None:
                    results.append([])
                    continue
                columns = [item[0] for item in cursor.description]
                results.append(
                    [dict(zip(columns, row)) for row in cursor.fetchall()]
                )
        return results


def sample_post(post_id: int) -> dict:
    return {
        "external_post_id": str(post_id),
        "post_url": f"https://example.com/{post_id}",
        "subject": "일반",
        "title": f"post {post_id}",
        "created_at": "2026-07-15T15:00:00Z",
        "created_at_raw": "2026-07-16 00:00:00",
        "created_at_basis": "source",
        "created_at_precision": "second",
        "upvotes": 4,
        "comments": 0,
        "qualifies_by": "upvotes",
    }


class PostTimeTests(unittest.TestCase):
    def test_utc_seconds_preserve_order_independent_of_arrival_and_timezone(self):
        utc = ["0001-01-01T00:00:00Z", "2026-12-18T05:59:59Z", "2026-12-18T06:00:00Z",
               "2038-01-19T03:14:08Z", "2286-11-20T17:46:40Z", "9999-12-31T23:59:59Z"]
        keys = [post_time_key(t) for t in utc]
        self.assertEqual(keys[:3], [*utc[:2], "U001797573600"])
        self.assertEqual(keys[2], post_time_key("2026-12-18T15:00:00+09:00"))
        self.assertEqual(keys, sorted(keys))
        self.assertEqual([expand_post_time(k) for k in keys], utc)
        for key in ["U001797573599", "U253402300800", "U1797573600", "U00179757360０"]:
            with self.assertRaises(ValueError):
                expand_post_fields({"created_at": key})


class BlockDetectionTests(unittest.TestCase):
    def test_normal_board_content_does_not_block_on_title_words(self) -> None:
        html = (
            '<tr class="ub-content" data-no="1">'
            "captcha access denied attention required"
            "</tr>"
        )

        self.assertEqual(detect_blocked_html(html), "")

    def test_challenge_dom_without_board_rows_is_detected(self) -> None:
        html = '<html><script src="/cdn-cgi/challenge-platform/test.js"></script></html>'

        self.assertEqual(detect_blocked_html(html), "Cloudflare browser challenge")


class FetchHtmlTests(unittest.TestCase):
    def test_dc_evidence_compares_the_final_origin_without_exposing_redirects(self):
        url = get_target("dcinside-singularity").page_url(1)
        for final, same in (("https://GALL.DCINSIDE.COM:443/private", True),
                            ("https://gall.dcinside.com:444/private", False),
                            ("https://gall.dcinside.com.other.test/private", False),
                            ("https://gall.dcinside.com:bad/private", None)):
            with self.subTest(final=final):
                failure = error.HTTPError(final, 403, "blocked", {}, None)
                with patch("crawler.jobs.scan_new_posts.request.urlopen", side_effect=failure):
                    with self.assertRaises(CrawlBlockedError) as caught:
                        fetch_html(url)
                self.assertIs(caught.exception.block_response.get("same_origin"), same)
                self.assertNotIn("private", str(caught.exception.block_response))

    def test_dc_challenge_header_stops_before_reading_even_a_success_response(self):
        url = get_target("dcinside-ai-utilize").page_url(1)
        with patch("crawler.jobs.scan_new_posts.request.urlopen") as transport:
            response = transport.return_value.__enter__.return_value
            response.status = 200
            response.url = "https://example.test/secret"
            response.headers = {"cf-mitigated": "challenge", "Set-Cookie": "private"}
            with self.assertRaises(CrawlBlockedError) as caught:
                fetch_html(url)
            response.read.assert_not_called()
        self.assertEqual(caught.exception.block_response, {
            "http_status": 200, "same_origin": False, "cf_mitigated": "challenge",
        })
        self.assertNotIn("secret", str(caught.exception))

    def test_dc_block_without_marker_never_infers_challenge_from_ray_or_body(self):
        url = get_target("dcinside-singularity").page_url(1)
        for status in (403, 429, 430):
            with self.subTest(status=status):
                body = io.BytesIO(b"<title>Just a moment...</title>")
                headers = {"CF-Mitigated": "challenge-other", "CF-Ray": "0123456789abcdef-ICN\nsecret"}
                failure = error.HTTPError(url, status, "private", headers, body)
                with patch("crawler.jobs.scan_new_posts.request.urlopen", side_effect=failure):
                    with self.assertRaises(CrawlBlockedError) as caught:
                        fetch_html(url)
                self.assertTrue(body.closed)
                self.assertEqual(caught.exception.block_response, {
                    "http_status": status, "same_origin": True,
                })
                self.assertNotIn("private", str(caught.exception))

    def test_dc_unmarked_unavailable_and_other_origins_keep_existing_classification(self):
        for url, headers in (
            (get_target("dcinside-singularity").page_url(1), {"CF-Ray": "0123456789abcdef-ICN"}),
            ("https://other.test/list", {"CF-Mitigated": "challenge"}),
        ):
            with self.subTest(url=url):
                failure = error.HTTPError(url, 503, "unavailable", headers, None)
                with patch("crawler.jobs.scan_new_posts.request.urlopen", side_effect=failure):
                    with self.assertRaises(CrawlTransientError):
                        fetch_html(url)

    def test_supports_a_caller_owned_transport(self) -> None:
        class Response:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self) -> bytes:
                return b"<html>ok</html>"

        calls = []

        def open_url(http_request, *, timeout):
            calls.append((http_request.full_url, timeout))
            return Response()

        result = fetch_html(
            "https://example.com/list",
            5,
            open_url=open_url,
        )

        self.assertEqual(result, "<html>ok</html>")
        self.assertEqual(calls, [("https://example.com/list", 5)])

    def test_direct_transport_timeout_uses_timeout_subclass(self) -> None:
        with patch(
            "crawler.jobs.scan_new_posts.request.urlopen",
            side_effect=socket.timeout("timed out"),
        ):
            with self.assertRaises(CrawlTimeoutError):
                fetch_html("https://example.com/list", 5)

    def test_url_error_wrapping_transport_timeout_uses_timeout_subclass(self) -> None:
        with patch(
            "crawler.jobs.scan_new_posts.request.urlopen",
            side_effect=error.URLError(socket.timeout("timed out")),
        ):
            with self.assertRaises(CrawlTimeoutError):
                fetch_html("https://example.com/list", 5)

    def test_http_timeout_status_stays_generic_transient(self) -> None:
        http_error = error.HTTPError(
            "https://example.com/list",
            408,
            "Request Timeout",
            {},
            None,
        )

        with patch(
            "crawler.jobs.scan_new_posts.request.urlopen",
            side_effect=http_error,
        ):
            with self.assertRaises(CrawlTransientError) as raised:
                fetch_html("https://example.com/list", 5)

        self.assertNotIsInstance(raised.exception, CrawlTimeoutError)

    def test_non_timeout_url_errors_stay_generic_transient(self) -> None:
        reasons = (
            socket.gaierror("name resolution failed"),
            ConnectionResetError("connection reset"),
        )

        for reason in reasons:
            with self.subTest(error=type(reason).__name__):
                with patch(
                    "crawler.jobs.scan_new_posts.request.urlopen",
                    side_effect=error.URLError(reason),
                ):
                    with self.assertRaises(CrawlTransientError) as raised:
                        fetch_html("https://example.com/list", 5)

                self.assertNotIsInstance(raised.exception, CrawlTimeoutError)

    def test_interrupted_response_errors_are_generic_transient(self) -> None:
        errors = (
            http.client.RemoteDisconnected("remote closed the connection"),
            http.client.IncompleteRead(b"partial", 10),
            ConnectionResetError("connection reset"),
        )

        for transport_error in errors:
            with self.subTest(error=type(transport_error).__name__):
                with patch(
                    "crawler.jobs.scan_new_posts.request.urlopen",
                    side_effect=transport_error,
                ):
                    with self.assertRaises(CrawlTransientError) as raised:
                        fetch_html("https://example.com/list", 5)

                self.assertNotIsInstance(raised.exception, CrawlTimeoutError)

    def test_http_5xx_stays_generic_transient(self) -> None:
        http_error = error.HTTPError(
            "https://example.com/list",
            503,
            "Service Unavailable",
            {},
            None,
        )

        with patch(
            "crawler.jobs.scan_new_posts.request.urlopen",
            side_effect=http_error,
        ):
            with self.assertRaises(CrawlTransientError) as raised:
                fetch_html("https://example.com/list", 5)

        self.assertNotIsInstance(raised.exception, CrawlTimeoutError)

    def test_http_block_statuses_stay_blocked(self) -> None:
        for status in (403, 429, 430):
            with self.subTest(status=status):
                http_error = error.HTTPError(
                    "https://example.com/list",
                    status,
                    "Blocked",
                    {},
                    None,
                )
                with patch(
                    "crawler.jobs.scan_new_posts.request.urlopen",
                    side_effect=http_error,
                ):
                    with self.assertRaises(CrawlBlockedError):
                        fetch_html("https://example.com/list", 5)


class DirectScanLayoutTests(unittest.TestCase):
    def test_zeus_scan_threads_layout_and_weighted_policy(self) -> None:
        constructor_args = []

        class Diagnostics:
            is_collection_safe = True

        class FakeParser:
            def __init__(self, **kwargs):
                constructor_args.append(kwargs)
                self.diagnostics = Diagnostics()
                self.posts = [
                    DcinsidePost(
                        external_post_id="2",
                        subject="",
                        title="comments contribute to the weighted score",
                        post_url="https://example.com/2",
                        created_at="2026-07-16T00:00:00+09:00",
                        created_at_raw="2026-07-16 00:00:00",
                        created_at_basis="source",
                        created_at_precision="second",
                        upvotes=2,
                        comments=100_000,
                        qualifies_by="comments",
                    ),
                    DcinsidePost(
                        external_post_id="3",
                        subject="",
                        title="three upvotes alone do not qualify",
                        post_url="https://example.com/3",
                        created_at="2026-07-16T00:01:00+09:00",
                        created_at_raw="2026-07-16 00:01:00",
                        created_at_basis="source",
                        created_at_precision="second",
                        upvotes=3,
                        comments=0,
                        qualifies_by="none",
                    ),
                ]

            def feed(self, html):
                self.html = html

        with (
            patch("crawler.jobs.scan_new_posts.fetch_html", return_value="<html />"),
            patch("crawler.jobs.scan_new_posts.DcinsideListParser", FakeParser),
        ):
            result = scan_target(
                get_target("dcinside-zeus-pride"),
                pages=1,
                page_delay_seconds=0,
            )

        self.assertEqual(len(constructor_args), 1)
        self.assertEqual(constructor_args[0]["policy"], "weighted-engagement")
        self.assertEqual(
            constructor_args[0]["subject_rules"],
            get_target("dcinside-zeus-pride").subject_rules,
        )
        self.assertEqual(constructor_args[0]["subject_cell_mode"], "optional")
        self.assertEqual(
            [post["external_post_id"] for post in result["posts"]],
            ["2"],
        )


class SourceBootstrapTests(unittest.TestCase):
    def test_source_state_guard_uses_one_query_and_keeps_missing_source_as_noop(
        self,
    ) -> None:
        recording_client = RecordingClient()
        missing_source_key = "missing-source"
        checked_at = "2026-07-25T00:00:00+00:00"

        ensure_source_state(recording_client, missing_source_key, checked_at)

        self.assertEqual(len(recording_client.calls), 1)
        sql, params = recording_client.calls[0]
        self.assertIn("INSERT OR IGNORE INTO source_state", sql)
        self.assertIn("WHERE EXISTS", sql)
        self.assertEqual(
            params,
            [
                missing_source_key,
                "2026-07-25T00:00:00Z",
                "2026-07-25T00:00:00Z",
                missing_source_key,
            ],
        )

        sqlite_client = SqliteClient()
        ensure_source_state(sqlite_client, missing_source_key, checked_at)
        self.assertEqual(
            sqlite_client.query("SELECT source_key FROM source_state"),
            [],
        )

    def test_d1_capable_client_bootstraps_source_in_one_ordered_batch(self) -> None:
        client = BatchRecordingClient()
        target = get_target("dcinside-ai-utilize")
        checked_at = "2026-07-25T00:00:00+00:00"

        upsert_source(client, target, checked_at)

        self.assertEqual(len(client.batches), 1)
        statements = client.batches[0]
        self.assertEqual(len(statements), 4)
        self.assertIn("INSERT INTO archives", statements[0][0])
        self.assertIn("INSERT INTO sources", statements[1][0])
        self.assertIn("INSERT OR IGNORE INTO archive_stats", statements[2][0])
        self.assertIn("INSERT OR IGNORE INTO source_state", statements[3][0])
        self.assertNotIn("SELECT source_key", "\n".join(sql for sql, _ in statements))
        self.assertEqual(
            client.batch_labels[0],
            ("source.bootstrap",) * len(statements),
        )
        self.assertEqual(
            statements[0][1],
            [
                "dcinside-agent-stack",
                "AI 활용",
                "디시인사이드 AI 활용 갤러리 인기글",
                20,
                1,
                "2026-07-25T00:00:00Z",
                "2026-07-25T00:00:00Z",
            ],
        )
        self.assertEqual(
            statements[1][1],
            [
                "dcinside-ai-utilize",
                "dcinside-agent-stack",
                "dcinside",
                "AI 활용 마이너 갤러리",
                "https://gall.dcinside.com/mgallery/board/lists/?id=ai_utilize",
                5,
                50,
                "2026-07-25T00:00:00Z",
                "2026-07-25T00:00:00Z",
            ],
        )
        self.assertEqual(
            statements[2][1],
            ["dcinside-agent-stack", "2026-07-25T00:00:00Z"],
        )
        self.assertEqual(
            statements[3][1],
            [
                "dcinside-ai-utilize",
                "2026-07-25T00:00:00Z",
                "2026-07-25T00:00:00Z",
                "dcinside-ai-utilize",
            ],
        )

    def test_query_only_sqlite_client_bootstraps_and_preserves_source_state(
        self,
    ) -> None:
        client = SqliteClient()
        target = get_target("dcinside-ai-utilize")
        first_checked_at = "2026-07-25T00:00:00+00:00"
        second_checked_at = "2026-07-25T01:00:00+00:00"

        upsert_source(client, target, first_checked_at)
        client.query(
            """
            UPDATE source_state
            SET backfill_anchor_post_id = ?,
                updated_at = ?
            WHERE source_key = ?
            """,
            ["123", "preserved-state-timestamp", target.key],
        )
        archive_timestamp = client.query("SELECT updated_at FROM archives WHERE archive_key = ?", [target.archive_key])[0]["updated_at"]
        upsert_source(client, target, second_checked_at)

        self.assertEqual(
            client.query(
                """
                SELECT
                  archives.archive_key,
                  archives.updated_at AS archive_updated_at,
                  sources.source_key,
                  sources.updated_at AS source_updated_at,
                  source_state.backfill_anchor_post_id,
                  source_state.updated_at AS state_updated_at
                FROM sources
                JOIN archives ON archives.archive_key = sources.archive_key
                JOIN source_state ON source_state.source_key = sources.source_key
                WHERE sources.source_key = ?
                """,
                [target.key],
            ),
            [
                {
                    "archive_key": "dcinside-agent-stack",
                    "archive_updated_at": archive_timestamp,
                    "source_key": "dcinside-ai-utilize",
                    "source_updated_at": "2026-07-25T00:00:00Z",
                    "backfill_anchor_post_id": "123",
                    "state_updated_at": "preserved-state-timestamp",
                }
            ],
        )


class SearchPageRefreshTests(unittest.TestCase):
    first = "2026-07-16T00:00:00Z"
    later = "2026-07-16T00:15:00Z"

    class Client(SqliteClient):
        def __init__(self):
            super().__init__()
            self.refreshes = []

        def batch_with_labels(self, statements, labels):
            result = self.batch(statements)
            if "post.refresh" in labels:
                self.refreshes.append((list(map(len, result)), statements))
            return [{"success": True, "results": rows} for rows in result]

    def setUp(self):
        self.old = SqliteClient()
        self.new = self.Client()
        # Schema seeds use SQLite's current second. Start the two writers
        # from the same snapshot even if setup crosses a second boundary.
        self.old.connection.backup(self.new.connection)
        self.board = get_target("fmkorea-best-munich-search")
        self.second = get_target("fmkorea-best-bayern-search")
        self.posts = [sample_post(i) for i in range(1, 21)]
        for client in (self.old, self.new):
            for target in (self.board, self.second):
                upsert_source(client, target, self.first)
            upsert_posts(client, self.board, self.posts, self.first)
        self.assertEqual(self.new.refreshes[0][0], [0, 0, 0])
        self.new.refreshes.clear()

    def assert_same(self):
        rows = self.new.query(f"""SELECT posts.*, {observation_sql('last_seen_at')} AS effective_last,
                                 {observation_sql('post_url')} AS effective_link,
                                 {observation_sql('fetched_at')} AS effective_fetch FROM posts ORDER BY id""")
        for row in rows:
            row["last_seen_at"] = row.pop("effective_last")
            row["post_url"] = row.pop("effective_link")
            row["fetched_at"] = row.pop("effective_fetch")
        self.assertEqual(rows, self.old.query("SELECT * FROM posts ORDER BY id"))
        for table in ("archive_stats", "archive_subject_stats", "sqlite_sequence"):
            sql = "SELECT * FROM " + table + " ORDER BY rowid"
            self.assertEqual(self.new.query(sql), self.old.query(sql))

    def test_departures_seek_post_ids_even_with_a_large_canonical_index(self):
        # Reproduce a database upgraded via 002, including the explicit
        # canonical index. Test both an install over 052 and fresh DDL.
        db = self.new.connection
        sql_dir = Path(__file__).resolve().parents[1] / "cloudflare" / "migrations"
        triggers = "SELECT name,sql FROM sqlite_schema WHERE type IN ('trigger','view') AND name LIKE 'fm_search_%' ORDER BY 1"
        expected = list(db.execute(triggers))
        db.executescript("DROP VIEW fm_search_times; DROP TABLE fm_search_pages;")
        db.executescript((sql_dir / "052_fm_search_pages.sql").read_text(encoding="utf-8"))
        self.new.query("""INSERT INTO fm_search_pages(source_key,observed_at,stamps)
            SELECT ?,?,json_group_object(id,?) FROM posts""", [self.board.key, self.later, self.later])
        frame = self.new.query("SELECT * FROM fm_search_pages")
        for _ in range(2):
            db.executescript((sql_dir / "053_fm_search_seeks.sql").read_text(encoding="utf-8"))
            self.assertEqual(self.new.query("SELECT * FROM fm_search_pages"), frame)
        db.executescript((sql_dir / "054_fm_search_links.sql").read_text(encoding="utf-8"))
        self.assertEqual(list(db.execute(triggers)), expected)
        self.assertEqual(self.new.query("SELECT * FROM fm_search_pages"), [dict(frame[0], links="{}")])
        db.executescript("""
            CREATE UNIQUE INDEX idx_posts_archive_canonical ON posts(archive_key,canonical_post_key);
            WITH RECURSIVE ids(i) AS (VALUES(1000) UNION ALL SELECT i+1 FROM ids WHERE i<11000)
            INSERT INTO posts (source_key,archive_key,canonical_post_key,external_post_id,
                post_url,title,created_at,created_at_raw,fetched_at,first_seen_at,last_seen_at,qualifies_by)
            SELECT p.source_key,p.archive_key,'other:'||i,cast(i as text),
                p.post_url,p.title,p.created_at,p.created_at_raw,p.fetched_at,p.first_seen_at,p.last_seen_at,p.qualifies_by
            FROM ids CROSS JOIN posts p WHERE p.id=1;
        """)
        # Bound VM work, including the trigger subprograms. A full range
        # walk of the 10,001 distractors cannot finish within this allowance.
        for sql in ("UPDATE fm_search_pages SET stamps=stamps",
                    """UPDATE fm_search_pages SET stamps=json_remove(stamps,'$."1"')""",
                    "DELETE FROM fm_search_pages"):
            db.set_progress_handler(lambda: 1, 12000)
            try:
                db.execute(sql)
            finally:
                db.set_progress_handler(None, 0)
        self.assertEqual(db.execute("SELECT count(*) FROM posts WHERE last_seen_at=?", (self.later,)).fetchone()[0], 20)
        self.assertEqual(db.execute("SELECT count(*) FROM posts").fetchone()[0], 10021)

    def test_unchanged_scores_keep_latest_urls_titles_and_exact_clocks(self):
        changed = [{**post, "title": '두 번째 "검색" 결과 🔵', "subject": "바꾸지 않음",
                    "post_url": post["post_url"] + "?other=1", "created_at_raw": "다른 표기"}
                   for post in reversed(self.posts)]
        for client in self.old, self.new:
            upsert_posts(client, self.second, changed, self.later)
        self.assert_same()
        [(counts, statements)] = self.new.refreshes
        self.assertEqual(counts, [1, 1, 20])
        for sql, params in statements:
            plan = self.new.query("EXPLAIN QUERY PLAN " + sql, params)
            self.assertTrue(any("canonical_post_key=?" in p["detail"] for p in plan))
        before = self.new.connection.total_changes
        upsert_posts(self.new, self.second, changed, self.later)
        self.assertEqual(self.new.connection.total_changes, before)
        self.assert_same()

    def test_steady_page_writes_only_its_clock_and_stats_and_identical_retry_is_free(self):
        raw = self.new.query("SELECT * FROM posts ORDER BY id")
        before = self.new.connection.total_changes
        for client in self.old, self.new:
            upsert_posts(client, self.board, self.posts, self.later)
        self.assert_same()
        self.assertEqual(self.new.connection.total_changes - before, 2)
        self.assertEqual(self.new.query("SELECT * FROM posts ORDER BY id"), raw)
        upsert_posts(self.new, self.board, self.posts, self.later)
        self.assertEqual(self.new.connection.total_changes - before, 2)
        self.assert_same()
        updated = [*self.posts[:-1], dict(self.posts[-1], title="revised")]
        for client in self.old, self.new:
            upsert_posts(client, self.board, updated, "2026-07-16T00:30:00Z")
        self.assertEqual(self.new.connection.total_changes - before, 5)
        self.assertEqual(self.new.refreshes[-1][0], [1, 1, 1])
        self.assert_same()

    def test_link_only_observations_share_pages_and_equal_time_retry_uses_effective_link(self):
        raw = self.new.query("SELECT * FROM posts ORDER BY id")
        before = self.new.connection.total_changes
        a = [dict(p, post_url=p["post_url"] + "?q=뮌헨&test=%20") for p in self.posts]
        b = [dict(p, post_url=p["post_url"] + "?q=bayern") for p in self.posts]
        for i, (target, page) in enumerate([(self.board, a), (self.second, b),
                                            (self.board, a), (self.second, b)]):
            stamp = f"2026-07-16T00:{15+i}:00Z"
            for client in self.old, self.new:
                upsert_posts(client, target, page, stamp)
                upsert_posts(client, target, page, stamp)
            self.assertEqual(self.new.connection.total_changes - before, 2 * (i + 1))
            self.assertEqual(self.new.query("SELECT * FROM posts ORDER BY id"), raw)
            self.assert_same()
        # Same instant but the source now points back to the physical URL.
        for client in self.old, self.new:
            upsert_posts(client, self.board, self.posts[:2], stamp)
        self.assert_same()
        # A later fallback heartbeat cannot lose the previous effective URL.
        for client in self.old, self.new:
            upsert_posts(client, self.second, b[:6], "2026-07-16T00:20:00Z")
        self.assert_same()
        self.new.query("DELETE FROM fm_search_pages")
        self.assert_same()

    def test_oversized_or_unrecognized_links_use_regular_updates(self):
        for i, link in enumerate(("https://example.com/" + "가" * 325, "/relative")):
            for client in self.old, self.new:
                upsert_posts(client, self.board, [dict(p, post_url=link) for p in self.posts],
                             f"2026-07-16T00:{15+i}:00Z")
            self.assertFalse(self.new.refreshes)
            self.assert_same()

    def test_departures_restore_exact_last_clock_even_with_overlapping_search_and_board(self):
        board = get_target("fmkorea-bayern-board")
        for client in self.old, self.new:
            upsert_source(client, board, self.first)
            client.query("""UPDATE posts SET fetched_at=last_seen_at,first_seen_at=last_seen_at,
                            first_seen_s=NULL WHERE id%2=0""")
        for target, page, stamp in [
                (self.board, self.posts, self.later),
                (self.second, self.posts[:12], "2026-07-16T00:16:00Z"),
                (self.board, self.posts[5:], "2026-07-16T00:20:00Z"),
                (board, self.posts[1:5], "2026-07-16T00:21:00Z"),
                (self.second, self.posts[8:19], "2026-07-16T00:31:00Z")]:
            page = [dict(p, post_url=p["post_url"] + "?search=" + target.key) for p in page]
            for client in self.old, self.new:
                upsert_posts(client, target, page, stamp)
            self.assert_same()
        self.assertEqual(len(self.new.query("SELECT * FROM fm_search_pages")), 2)
        self.new.query("DELETE FROM fm_search_pages")
        self.assertEqual(self.new.query("SELECT * FROM posts ORDER BY id"),
                         self.old.query("SELECT * FROM posts ORDER BY id"))
        self.assert_same()

    def test_failed_gate_preserves_previous_search_membership_and_records_score_changes(self):
        for client in self.old, self.new:
            upsert_posts(client, self.board, self.posts, self.later)
        frames = self.new.query("SELECT * FROM fm_search_pages")
        changed = [dict(self.posts[0], upvotes=115, comments=17), *self.posts[1:]]
        for client in self.old, self.new:
            upsert_posts(client, self.board, changed, "2026-07-16T01:15:00Z")
        self.assertEqual(self.new.refreshes[-1][0], [0, 0, 0])
        self.assertEqual(self.new.query("SELECT * FROM fm_search_pages"), frames)
        self.assert_same()

    def test_old_arrival_cannot_regress_a_page_clock(self):
        upsert_posts(self.new, self.board, self.posts, self.later)
        upsert_posts(self.new, self.board, self.posts, "2026-07-16T00:14:59Z")
        self.assertEqual(self.new.refreshes[-1][0], [0, 0, 0])
        self.assertEqual(self.new.query(f"SELECT DISTINCT {observation_sql('last_seen_at')} AS t FROM posts"),
                         [{"t": self.later}])
        self.new.query("DELETE FROM fm_search_pages")
        self.assertEqual(self.new.query("SELECT DISTINCT last_seen_at AS t FROM posts"), [{"t": self.later}])

    def test_fast_refresh_after_source_time_change_uses_the_stored_clock(self):
        posts = [dict(post, created_at="2026-12-18T15:00:00+09:00") for post in self.posts]
        for client in self.old, self.new:
            upsert_posts(client, self.board, posts, "2026-12-18T06:10:00Z")
        self.new.refreshes.clear()
        for client in self.old, self.new:
            upsert_posts(client, self.second, posts, "2026-12-18T06:20:00Z")
        self.assert_same()
        self.assertEqual(self.new.refreshes[0][0], [1, 1, 0])
        rows = self.new.query("SELECT created_at FROM posts")
        self.assertEqual(rows, [{"created_at": "U001797573600"}] * 20)

    def test_partial_matches_take_the_original_path_without_early_updates(self):
        for i, change in enumerate((
            {"upvotes": 8}, {"comments": 11}, {"created_at": "2026-07-15T15:02:00Z"},
            {"external_post_id": "21"}, {},
        )):
            posts = self.posts[:-1] + [{**self.posts[-1], **change}]
            stamp = f"2026-07-16T01:0{i}:00Z"
            for client in self.old, self.new:
                if not change:
                    mark_posts_deleted(client, self.board, ["2"])
                upsert_posts(client, self.board, posts, stamp)
            self.assertEqual(self.new.refreshes[-1][0], [0, 0, 0])
            self.assert_same()

    def test_callback_and_duplicates_stay_on_existing_chunk_boundaries(self):
        for seq in (self.posts, self.posts + self.posts[:1]):
            stored = []
            for client in self.old, self.new:
                upsert_posts(client, self.board, seq, self.later,
                             stored.append if seq is self.posts else None)
            self.assert_same()
            if seq is self.posts:
                self.assertEqual(stored, [7, 7, 6] * 2)
        self.assertEqual(self.new.refreshes, [])

    def test_failed_update_rolls_back_the_stats_gate(self):
        self.new.connection.executescript("""
            CREATE TRIGGER reject_refresh BEFORE UPDATE ON posts WHEN OLD.external_post_id = '19'
            BEGIN SELECT RAISE(ABORT, 'test failure'); END;
        """)
        with self.assertRaisesRegex(sqlite3.IntegrityError, "test failure"):
            upsert_posts(self.new, self.second, [dict(r, title="changed") for r in self.posts], self.later)
        self.assertFalse(self.new.query("SELECT * FROM fm_search_pages"))
        self.assert_same()

    def test_bound_parameters_and_strings_that_cannot_round_trip_as_json(self):
        for n in (23, 24):
            items = [sample_post(i) for i in range(1, n + 1)]
            before = len(self.new.refreshes)
            for client in self.old, self.new:
                upsert_posts(client, self.second, items, self.later)
            self.assert_same()
            self.assertEqual(len(self.new.refreshes), before + int(n == 23))
            for _, params in self.new.refreshes[0][1]:
                self.assertLessEqual(len(params), 100)
        self.new.refreshes.clear()
        self.posts[0]["title"] = "보존\x00문자"
        for client in self.old, self.new:
            upsert_posts(client, self.second, self.posts, "2026-07-16T01:00:00Z")
        self.assertEqual(self.new.refreshes, [])
        self.assert_same()


class BatchedPostUpsertTests(unittest.TestCase):
    def test_confirmed_deletion_is_reversible_and_idempotent(self) -> None:
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        checked_at = "2026-07-16T00:00:00+00:00"
        upsert_source(client, target, checked_at)
        upsert_posts(client, target, [sample_post(1), sample_post(2)], checked_at)

        self.assertEqual(mark_posts_deleted(client, target, ["1", 1, "999"]), 1)
        self.assertEqual(mark_posts_deleted(client, target, ["1"]), 0)
        self.assertEqual(
            client.query(
                "SELECT external_post_id, status FROM posts ORDER BY external_post_id"
            ),
            [
                {"external_post_id": "1", "status": "deleted"},
                {"external_post_id": "2", "status": "active"},
            ],
        )

        restored = {**sample_post(1), "upvotes": 9, "comments": 3}
        update_finalized_posts(
            client,
            target,
            [restored],
            "2026-07-16T01:00:00+00:00",
        )

        self.assertEqual(
            client.query(
                "SELECT status, upvotes, comments FROM posts WHERE external_post_id = ?",
                ["1"],
            ),
            [{"status": "active", "upvotes": 9, "comments": 3}],
        )
        self.assertEqual(
            client.query(
                """
                SELECT active_post_count, subject_options_json
                FROM archive_stats WHERE archive_key = ?
                """,
                [target.archive_key],
            ),
            [{"active_post_count": 2, "subject_options_json": '["일반"]'}],
        )
        self.assertEqual(
            client.query(
                """
                SELECT subject, active_post_count
                FROM archive_subject_stats WHERE archive_key = ?
                """,
                [target.archive_key],
            ),
            [{"subject": "일반", "active_post_count": 2}],
        )

    def test_subject_stats_are_created_automatically_and_drop_zero_rows(self) -> None:
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        checked_at = "2026-07-16T00:00:00+00:00"
        upsert_source(client, target, checked_at)
        upsert_posts(
            client,
            target,
            [
                {**sample_post(1), "subject": "공지"},
                {**sample_post(2), "subject": "일반"},
            ],
            checked_at,
        )

        self.assertEqual(mark_posts_deleted(client, target, ["1"]), 1)
        self.assertEqual(
            client.query(
                """
                SELECT subject, active_post_count
                FROM archive_subject_stats
                WHERE archive_key = ? ORDER BY subject
                """,
                [target.archive_key],
            ),
            [{"subject": "일반", "active_post_count": 1}],
        )
        self.assertEqual(
            client.query(
                """
                SELECT active_post_count, subject_options_json
                FROM archive_stats WHERE archive_key = ?
                """,
                [target.archive_key],
            ),
            [{"active_post_count": 1, "subject_options_json": '["일반"]'}],
        )

    def test_long_subject_stays_in_stats_but_not_subject_options(self) -> None:
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        checked_at = "2026-07-16T00:00:00+00:00"
        long_subject = "가" * 101
        upsert_source(client, target, checked_at)
        upsert_posts(
            client,
            target,
            [{**sample_post(1), "subject": long_subject}],
            checked_at,
        )

        self.assertEqual(
            client.query(
                """
                SELECT active_post_count, subject_options_json
                FROM archive_stats WHERE archive_key = ?
                """,
                [target.archive_key],
            ),
            [{"active_post_count": 1, "subject_options_json": "[]"}],
        )
        self.assertEqual(
            client.query(
                """
                SELECT subject, active_post_count
                FROM archive_subject_stats WHERE archive_key = ?
                """,
                [target.archive_key],
            ),
            [{"subject": long_subject, "active_post_count": 1}],
        )

    def test_post_and_stats_batch_roll_back_together(self) -> None:
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        checked_at = "2026-07-16T00:00:00+00:00"
        upsert_source(client, target, checked_at)
        upsert_posts(client, target, [sample_post(1)], checked_at)
        client.query(
            "UPDATE archive_stats SET active_post_count = 0 WHERE archive_key = ?",
            [target.archive_key],
        )

        with self.assertRaises(sqlite3.IntegrityError):
            mark_posts_deleted(client, target, ["1"])

        self.assertEqual(
            client.query("SELECT status FROM posts WHERE external_post_id = '1'"),
            [{"status": "active"}],
        )

    def test_finalizer_applies_combined_rule_only_to_new_posts(self) -> None:
        client = RecordingClient()
        posts = [
            {
                **sample_post(1),
                "upvotes": 0,
                "comments": 15,
                "qualifies_by": "none",
            },
            {
                **sample_post(2),
                "upvotes": 3,
                "comments": 20,
                "qualifies_by": "upvotes+comments",
            },
        ]

        update_finalized_posts(
            client,
            get_target("dcinside-singularity"),
            posts,
            "2026-07-16T00:00:00+00:00",
        )

        insert_calls = [
            (sql, params)
            for sql, params in client.calls
            if "INSERT INTO posts" in sql
        ]
        self.assertEqual(len(insert_calls), 1)
        self.assertIn("2", insert_calls[0][1])
        self.assertNotIn("1", insert_calls[0][1])

    def test_finalizer_uses_zeus_weighted_policy_for_new_posts(self) -> None:
        client = RecordingClient()
        posts = [
            {
                **sample_post(1),
                "upvotes": 2,
                "comments": 29,
                "qualifies_by": "none",
            },
            {
                **sample_post(2),
                "upvotes": 3,
                "comments": 20,
                "qualifies_by": "upvotes+comments",
            },
        ]

        update_finalized_posts(
            client,
            get_target("dcinside-zeus-pride"),
            posts,
            "2026-07-16T00:00:00+00:00",
        )

        insert_calls = [
            (sql, params)
            for sql, params in client.calls
            if "INSERT INTO posts" in sql
        ]
        self.assertEqual(len(insert_calls), 1)
        self.assertIn("2", insert_calls[0][1])
        self.assertNotIn("1", insert_calls[0][1])

    def test_multi_row_upserts_stay_within_the_d1_parameter_limit(self) -> None:
        client = BatchRecordingClient()
        posts = [sample_post(post_id) for post_id in range(1, POSTS_PER_UPSERT + 2)]

        upsert_posts(
            client,
            get_target("dcinside-singularity"),
            posts,
            "2026-07-16T00:00:00+00:00",
        )

        self.assertEqual(post_upsert_query_count(len(posts)), 2)
        self.assertEqual(len(client.batches), 2)
        self.assertEqual([len(batch) for batch in client.batches], [10, 10])
        upserts = [next(item for item in batch if "INSERT INTO posts" in item[0]) for batch in client.batches]
        heartbeats = [batch[-1] for batch in client.batches]
        self.assertTrue(all(len(params) <= 100 for batch in client.batches for _, params in batch))
        self.assertEqual([len(params) for _, params in upserts], [93, 15])
        self.assertEqual([len(params) for _, params in heartbeats], [12, 6])
        self.assertTrue(all("INSERT INTO posts" in sql for sql, _ in upserts))
        self.assertTrue(
            all("SET fetched_at = CASE WHEN first_seen_s IS NULL" in sql for sql, _ in heartbeats)
        )
        self.assertEqual(client.batch_labels, [
            ("stats", "stats", "stats", "stats", "post.upsert",
             "post.metrics", "post.metrics", "post.metrics", "post.content", "post.heartbeat")
        ] * 2)

    def test_metric_changes_do_not_touch_unrelated_index_columns(self) -> None:
        for changes, expected in (
            ({"upvotes": 8}, ["any", "upvotes"]),
            ({"comments": 12}, ["any", "comments"]),
            ({"upvotes": 8, "comments": 12}, ["any", "comments", "upvotes"]),
            ({"upvotes": 8, "title": "changed – title"}, ["any", "upvotes"]),
            ({"comments": 12, "created_at_raw": "yesterday"}, ["any", "comments"]),
            ({"upvotes": 8, "comments": 12, "title": "changed", "qualifies_by": "score"}, ["any", "comments", "upvotes"]),
            ({"title": "content only", "post_url": "https://example.com/changed"}, ["any"]),
        ):
            with self.subTest(changes=changes):
                client = SqliteClient()
                target = get_target("dcinside-singularity")
                upsert_source(client, target, "2026-07-16T00:00:00Z")
                upsert_posts(client, target, [sample_post(1)], "2026-07-16T00:00:00Z")
                client.connection.executescript("""
                    CREATE TABLE audit_updates(kind TEXT);
                    CREATE TRIGGER audit_any AFTER UPDATE ON posts
                    BEGIN INSERT INTO audit_updates VALUES ('any'); END;
                    CREATE TRIGGER audit_identity AFTER UPDATE OF archive_key,
                      canonical_post_key, created_at, status ON posts
                    BEGIN INSERT INTO audit_updates VALUES ('identity'); END;
                    CREATE TRIGGER audit_votes AFTER UPDATE OF upvotes ON posts
                    BEGIN INSERT INTO audit_updates VALUES ('upvotes'); END;
                    CREATE TRIGGER audit_comments AFTER UPDATE OF comments ON posts
                    BEGIN INSERT INTO audit_updates VALUES ('comments'); END;
                """)
                upsert_posts(client, target, [{**sample_post(1), **changes}], "2026-07-16T01:00:00Z")
                self.assertEqual(
                    [row["kind"] for row in client.query("SELECT kind FROM audit_updates ORDER BY kind")],
                    expected,
                )
                row = client.query("SELECT * FROM posts")[0]
                for column, value in changes.items():
                    self.assertEqual(row[column], value)
                self.assertEqual(row["last_seen_at"], "2026-07-16T01:00:00Z")
                self.assertEqual(client.query("SELECT active_post_count FROM archive_stats WHERE archive_key = ?", [target.archive_key])[0]["active_post_count"], 1)

    def test_subject_is_inserted_but_not_backfilled_on_conflict(self) -> None:
        client = RecordingClient()

        upsert_posts(
            client,
            get_target("dcinside-singularity"),
            [sample_post(1)],
            "2026-07-16T00:00:00+00:00",
        )

        sql, params = next(
            (sql, params)
            for sql, params in client.calls
            if "INSERT INTO posts" in sql
        )
        insert_clause, update_clause = sql.split(
            "ON CONFLICT DO UPDATE SET",
            1,
        )
        self.assertIn("subject", insert_clause)
        self.assertNotIn("subject", update_clause)
        self.assertIn("일반", params)

    def test_same_observation_chunks_only_revise_stats_when_values_change(self) -> None:
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        first = "2026-07-16T00:00:00Z"
        later = "2026-07-16T00:15:00Z"
        posts = [sample_post(i) for i in range(1, 13)]
        upsert_source(client, target, first)
        upsert_posts(client, target, posts, first)
        stats = lambda: client.query(
            "SELECT * FROM archive_stats WHERE archive_key = ?", [target.archive_key]
        )[0]
        before = stats()
        upsert_posts(client, target, posts, later)
        after = stats()
        self.assertEqual(after["stats_version"], before["stats_version"] + 1)
        self.assertEqual(after["active_post_count"], 12)
        self.assertEqual(after["latest_seen_at"], later)
        self.assertEqual(client.query("SELECT DISTINCT last_seen_at FROM posts"), [{"last_seen_at": later}])
        upsert_posts(client, target, posts, later)
        self.assertEqual(stats(), after)
        upsert_posts(client, target, [sample_post(13)], later)
        self.assertEqual(stats()["active_post_count"], 13)
        self.assertEqual(stats()["stats_version"], after["stats_version"] + 1)

    def test_mixed_observation_keeps_fields_with_their_keys_and_counts_late_additions(self) -> None:
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        first = "2026-07-16T00:00:00Z"
        later = "2026-07-16T00:15:00Z"
        upsert_source(client, target, first)
        original = [sample_post(i) for i in range(1, 13)]
        upsert_posts(client, target, original, first)
        client.connection.executescript("""
            CREATE TABLE observed(id INTEGER);
            CREATE TRIGGER audit_touch AFTER UPDATE ON posts
            BEGIN INSERT INTO observed VALUES (NEW.id); END;
        """)
        # Different positions, score changes and quotes exercise shared
        # parameter numbers in all four updates, including the final key.
        updated = []
        for n, row in enumerate(reversed(original)):
            updated.append({
                **row,
                "upvotes": n + 21 if n % 4 in (0, 1) else row["upvotes"],
                "comments": n + 33 if n % 4 in (0, 2) else row["comments"],
                "title": f"제목 {n} ' ?20" if n % 3 else row["title"],
                "created_at_raw": f"관측 {n}" if n % 2 else row["created_at_raw"],
                "subject": "변경하지 않음",
            })
        upsert_posts(client, target, updated, later)
        upsert_posts(client, target, updated, later)
        self.assertEqual(client.query("SELECT count(*) AS n, count(DISTINCT id) AS ids FROM observed"),
                         [{"n": 12, "ids": 12}])
        for post in updated:
            row = client.query("SELECT * FROM posts WHERE external_post_id=?", [post["external_post_id"]])[0]
            for field in ("upvotes", "comments", "title", "created_at_raw", "qualifies_by", "post_url"):
                self.assertEqual(row[field], post[field])
            self.assertIsInstance(row["first_seen_s"], int)
            self.assertEqual((row["subject"], expand_post_fields(row)["first_seen_at"], row["last_seen_at"]),
                             (original[0]["subject"], first, later))
        # The same archive timestamp must not suppress a newly found subject.
        extra = {**sample_post(13), "subject": "새 말머리"}
        upsert_posts(client, target, [*updated, extra], later)
        self.assertEqual(client.query(
            "SELECT subject, active_post_count FROM archive_subject_stats WHERE archive_key=? ORDER BY active_post_count",
            [target.archive_key]),
            [{"subject": "새 말머리", "active_post_count": 1},
             {"subject": original[0]["subject"], "active_post_count": 12}])

    def test_unchanged_rescan_updates_only_observation_times(self) -> None:
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        first_checked_at = "2026-07-16T00:00:00+00:00"
        next_checked_at = "2026-07-16T00:15:00+00:00"
        canonical_next_checked_at = "2026-07-16T00:15:00Z"
        upsert_source(client, target, first_checked_at)
        upsert_posts(client, target, [sample_post(1)], first_checked_at)
        client.connection.executescript(
            """
            CREATE TABLE post_update_audit (kind TEXT NOT NULL);
            CREATE TRIGGER audit_any_post_update
            AFTER UPDATE ON posts
            BEGIN
              INSERT INTO post_update_audit (kind) VALUES ('any');
            END;
            CREATE TRIGGER audit_material_post_update
            AFTER UPDATE OF
              archive_key, canonical_post_key, post_url, title, created_at,
              created_at_raw, upvotes, comments, qualifies_by, status
            ON posts
            BEGIN
              INSERT INTO post_update_audit (kind) VALUES ('material');
            END;
            """
        )

        upsert_posts(client, target, [sample_post(1)], next_checked_at)

        self.assertEqual(
            client.query(
                """
                SELECT title, upvotes, comments,
                       CASE WHEN fetched_at='=' THEN last_seen_at ELSE fetched_at END AS fetched_at,
                       last_seen_at, status
                FROM posts
                WHERE source_key = ? AND external_post_id = ?
                """,
                [target.key, "1"],
            ),
            [
                {
                    "title": "post 1",
                    "upvotes": 4,
                    "comments": 0,
                    "fetched_at": canonical_next_checked_at,
                    "last_seen_at": canonical_next_checked_at,
                    "status": "active",
                }
            ],
        )
        self.assertEqual(
            client.query(
                "SELECT kind, COUNT(*) AS updates "
                "FROM post_update_audit GROUP BY kind ORDER BY kind"
            ),
            [{"kind": "any", "updates": 1}],
        )

        client.query("DELETE FROM post_update_audit")
        upsert_posts(client, target, [sample_post(1)], next_checked_at)
        self.assertEqual(client.query("SELECT kind FROM post_update_audit"), [])

    def test_changed_rescan_uses_one_material_update(self) -> None:
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        first_checked_at = "2026-07-16T00:00:00+00:00"
        next_checked_at = "2026-07-16T00:15:00+00:00"
        canonical_next_checked_at = "2026-07-16T00:15:00Z"
        upsert_source(client, target, first_checked_at)
        upsert_posts(client, target, [sample_post(1)], first_checked_at)
        client.connection.executescript(
            """
            CREATE TABLE post_update_audit (kind TEXT NOT NULL);
            CREATE TRIGGER audit_any_post_update
            AFTER UPDATE ON posts
            BEGIN
              INSERT INTO post_update_audit (kind) VALUES ('any');
            END;
            CREATE TRIGGER audit_material_post_update
            AFTER UPDATE OF
              archive_key, canonical_post_key, post_url, title, created_at,
              created_at_raw, upvotes, comments, qualifies_by, status
            ON posts
            BEGIN
              INSERT INTO post_update_audit (kind) VALUES ('material');
            END;
            """
        )

        upsert_posts(
            client,
            target,
            [{**sample_post(1), "upvotes": 7, "qualifies_by": "upvotes"}],
            next_checked_at,
        )

        self.assertEqual(
            client.query(
                "SELECT upvotes, qualifies_by, last_seen_at FROM posts"
            ),
            [
                {
                    "upvotes": 7,
                    "qualifies_by": "upvotes",
                    "last_seen_at": canonical_next_checked_at,
                }
            ],
        )
        self.assertEqual(
            client.query(
                "SELECT kind, COUNT(*) AS updates "
                "FROM post_update_audit GROUP BY kind ORDER BY kind"
            ),
            [
                {"kind": "any", "updates": 1},
                {"kind": "material", "updates": 1},
            ],
        )

    def test_blank_title_is_persisted_with_canonical_identity(self) -> None:
        client = SqliteClient()
        target = get_target("dcinside-ai-utilize")
        checked_at = "2026-07-22T09:08:48+00:00"
        post_url = (
            "https://gall.dcinside.com/mgallery/board/view/"
            "?id=ai_utilize&no=7905&page=3"
        )
        upsert_source(client, target, checked_at)

        upsert_posts(
            client,
            target,
            [
                {
                    **sample_post(7905),
                    "post_url": post_url,
                    "title": "",
                }
            ],
            checked_at,
        )

        self.assertEqual(
            client.query(
                """
                SELECT canonical_post_key, external_post_id, post_url, title
                FROM posts
                """
            ),
            [
                {
                    "canonical_post_key": "~a7905",
                    "external_post_id": "7905",
                    "post_url": "dc1:a:3",
                    "title": "",
                }
            ],
        )

    def test_dc_keys_are_reversible_and_unrelated_namespaces_remain_literal(self):
        for name, board, prefix in [("dcinside-singularity", "thesingularity", "~s"),
                                     ("dcinside-ai-utilize", "ai_utilize", "~a")]:
            target = get_target(name)
            for i in ("1", "123456789012345678", "012", "file", "1:2", "１２", "3"*19):
                key = stored_post_key(target, i)
                full = f"dcinside:{board}:{i}"
                self.assertEqual(key, prefix+i if i in ("1", "123456789012345678") else full)
                self.assertEqual(expand_post_key(key), full)
            self.assertEqual(stored_post_key(replace(target, canonical_namespace="~other"), "1"),
                             "~other:1")
            self.assertEqual(stored_post_key(replace(target, archive_key="another"), "1"),
                             f"dcinside:{board}:1")
        with self.assertRaises(ValueError):
            expand_post_key("~s01")

    def test_old_and_compact_dc_keys_share_finalization_revival_and_heartbeat(self):
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        start = "2026-12-18T07:01:00Z"
        later = "2026-12-18T07:02:00Z"
        upsert_source(client, target, start)
        posts = [dict(sample_post(i), created_at="2026-12-18T06:00:00Z") for i in [1,2]]
        upsert_posts(client, target, posts, start)
        client.query("UPDATE posts SET canonical_post_key='dcinside:thesingularity:1' WHERE id=1")
        mark_posts_deleted(client, target, ["1", "2"])
        upsert_posts(client, target, posts, later)
        revived = client.query("SELECT * FROM posts ORDER BY id")
        self.assertEqual([r["canonical_post_key"] for r in revived], ["dcinside:thesingularity:1", "~s2"])
        self.assertEqual([expand_post_fields(dict(r))["canonical_post_key"] for r in revived],
                         ["dcinside:thesingularity:1", "dcinside:thesingularity:2"])
        self.assertEqual([r["status"] for r in revived], ["active", "active"])
        final = "2026-12-19T07:01:00Z"
        inputs = [dict(sample_post(i), upvotes=0, comments=1, qualifies_by="none") for i in (1,2,3)]
        update_finalized_posts(client, target, inputs, final)
        self.assertEqual(client.query("SELECT id,upvotes,comments,last_seen_at FROM posts ORDER BY id"),
                         [dict(id=i, upvotes=0, comments=1, last_seen_at=final) for i in (1,2)])
        self.assertEqual(client.query("SELECT active_post_count FROM archive_stats WHERE archive_key=?",
                                      [target.archive_key]), [{"active_post_count": 2}])
        for i, row in enumerate(client.query("SELECT * FROM posts ORDER BY id")):
            self.assertEqual(row["canonical_post_key"], revived[i]["canonical_post_key"])

    def test_legacy_and_compact_clocks_share_all_refresh_paths(self):
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        start = "2026-07-16T00:00:00Z"
        upsert_source(client, target, start)
        posts = [sample_post(1), sample_post(2)]
        upsert_posts(client, target, posts, start)
        client.query("UPDATE posts SET first_seen_at=?,first_seen_s=NULL,fetched_at=? WHERE id=1", [start, start])
        for minute, changes in enumerate(({}, {"title":"updated"}, {"upvotes":25}, {"comments":3},
                                          {"created_at":"2026-07-15T16:00:00Z"}), start=1):
            stamp = f"2026-07-16T00:0{minute}:00Z"
            upsert_posts(client, target, [{**p, **changes} for p in posts], stamp)
            legacy, compact = client.query("SELECT * FROM posts ORDER BY id")
            self.assertEqual((legacy["first_seen_at"],legacy["fetched_at"]), (start,stamp))
            self.assertEqual((compact["first_seen_at"],compact["fetched_at"]), ("","="))
            for row in (legacy, compact):
                expand_post_fields(row)
                self.assertEqual((row["first_seen_at"],row["fetched_at"],row["last_seen_at"]), (start,stamp,stamp))

    def test_url_compaction_requires_exact_source_id_and_template(self):
        url = "https://gall.dcinside.com/mgallery/board/view/?id=thesingularity&no=11&page=21"
        source = "dcinside-singularity"
        self.assertEqual(compact_post_url(source, "11", url), "dc1:s:21")
        self.assertEqual(expand_post_url("dc1:s:21", "11"), url)
        for key, external, other in [(source, "1", url), ("dcinside-ai-utilize", "11", url),
                                     (source, "11", url+"&q=keep"), (source, "11", url.replace("21", "01"))]:
            self.assertEqual(compact_post_url(key, external, other), other)
        with self.assertRaises(ValueError):
            expand_post_url("dc1:s:21", "11&page=4")

    def test_repeated_dc_scan_preserves_legacy_url_without_content_writes(self):
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        start = "2026-07-16T00:00:00Z"
        upsert_source(client, target, start)
        posts = [dict(sample_post(i), post_url=(
            f"https://gall.dcinside.com/mgallery/board/view/?id=thesingularity&no={i}&page=21"))
            for i in range(1, 8)]
        upsert_posts(client, target, posts, start)
        client.query("UPDATE posts SET first_seen_s=NULL,first_seen_at=?,fetched_at=?,post_url=? WHERE id=1",
                     [start, start, posts[0]["post_url"]])
        client.connection.executescript("""
            CREATE TRIGGER no_rewrite BEFORE UPDATE OF post_url ON posts
            BEGIN SELECT RAISE(ABORT, 'unchanged URL'); END;
        """)
        upsert_posts(client, target, posts, "2026-07-16T01:00:00Z")
        self.assertEqual([r["post_url"] for r in client.query("SELECT post_url FROM posts ORDER BY id")],
                         [posts[0]["post_url"]] + ["dc1:s:21"] * 6)

    def test_migrated_board_preserves_same_numbered_legacy_post(self) -> None:
        client = SqliteClient()
        migrated = get_target("dcinside-ai-utilize")
        legacy = replace(
            migrated,
            key="dcinside-agent-stack",
            board_name="에이전트 스택(Agent Stack) 마이너 갤러리",
            board_url=(
                "https://gall.dcinside.com/mgallery/board/lists/?id=agent_stack"
            ),
            list_url_template=(
                "https://gall.dcinside.com/mgallery/board/lists/"
                "?id=agent_stack&page={page}"
            ),
            canonical_namespace="dcinside:agent_stack",
        )
        checked_at = "2026-07-23T04:00:00+00:00"
        upsert_source(client, legacy, checked_at)
        client.query(
            """
            UPDATE source_state
            SET backfill_anchor_post_id = ?,
                state_metadata = ?,
                updated_at = ?
            WHERE source_key = ?
            """,
            [
                "523",
                '{"history_page_hint":168}',
                checked_at,
                legacy.key,
            ],
        )
        client.query(
            """
            INSERT INTO coverage_intervals (
              source_key, oldest_post_id, newest_post_id, checked_at,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            [legacy.key, 523, 625, checked_at, checked_at, checked_at],
        )
        client.query(
            """
            INSERT INTO crawl_runs (
              source_key, run_type, status, scanned_pages, scanned_posts,
              matched_posts, started_at, finished_at, error_message
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                legacy.key,
                "backfill_history",
                "completed",
                10,
                500,
                20,
                checked_at,
                checked_at,
                "",
            ],
        )
        upsert_posts(
            client,
            legacy,
            [
                {
                    **sample_post(533),
                    "post_url": (
                        "https://gall.dcinside.com/mgallery/board/view/"
                        "?id=agent_stack&no=533"
                    ),
                    "title": "legacy post",
                }
            ],
            checked_at,
        )

        upsert_source(client, migrated, "2026-07-23T05:00:00+00:00")
        upsert_posts(
            client,
            migrated,
            [
                {
                    **sample_post(533),
                    "post_url": (
                        "https://gall.dcinside.com/mgallery/board/view/"
                        "?id=ai_utilize&no=533"
                    ),
                    "title": "migrated post",
                }
            ],
            "2026-07-23T05:00:00+00:00",
        )

        self.assertEqual(
            client.query(
                """
                SELECT source_key, archive_key, canonical_post_key,
                       external_post_id, title
                FROM posts
                ORDER BY source_key
                """
            ),
            [
                {
                    "source_key": "dcinside-agent-stack",
                    "archive_key": "dcinside-agent-stack",
                    "canonical_post_key": "dcinside:agent_stack:533",
                    "external_post_id": "533",
                    "title": "legacy post",
                },
                {
                    "source_key": "dcinside-ai-utilize",
                    "archive_key": "dcinside-agent-stack",
                    "canonical_post_key": "~a533",
                    "external_post_id": "533",
                    "title": "migrated post",
                },
            ],
        )
        self.assertEqual(
            client.query(
                """
                SELECT source_key, backfill_anchor_post_id, state_metadata
                FROM source_state
                WHERE source_key IN (?, ?)
                ORDER BY source_key
                """,
                [legacy.key, migrated.key],
            ),
            [
                {
                    "source_key": "dcinside-agent-stack",
                    "backfill_anchor_post_id": "523",
                    "state_metadata": '{"history_page_hint":168}',
                },
                {
                    "source_key": "dcinside-ai-utilize",
                    "backfill_anchor_post_id": None,
                    "state_metadata": "{}",
                },
            ],
        )
        self.assertEqual(
            client.query(
                """
                SELECT source_key, oldest_post_id, newest_post_id
                FROM coverage_intervals
                """
            ),
            [
                {
                    "source_key": "dcinside-agent-stack",
                    "oldest_post_id": 523,
                    "newest_post_id": 625,
                }
            ],
        )
        self.assertEqual(
            client.query(
                """
                SELECT source_key, run_type, status
                FROM crawl_runs
                """
            ),
            [
                {
                    "source_key": "dcinside-agent-stack",
                    "run_type": "backfill_history",
                    "status": "completed",
                }
            ],
        )

    def test_empty_post_list_issues_no_query(self) -> None:
        client = RecordingClient()

        upsert_posts(
            client,
            get_target("dcinside-singularity"),
            [],
            "2026-07-16T00:00:00+00:00",
        )

        self.assertEqual(client.calls, [])
        self.assertEqual(post_upsert_query_count(0), 0)

    def test_existing_id_lookup_is_chunked_at_the_d1_parameter_limit(self) -> None:
        client = RecordingClient()
        posts = [
            {**sample_post(post_id), "upvotes": 0, "qualifies_by": "none"}
            for post_id in range(1, EXISTING_POST_IDS_PER_QUERY + 2)
        ]

        update_finalized_posts(
            client,
            get_target("dcinside-singularity"),
            posts,
            "2026-07-16T00:00:00+00:00",
        )

        select_calls = [
            (sql, params)
            for sql, params in client.calls
            if "SELECT external_post_id AS lookup_key" in sql
        ]
        self.assertEqual(len(select_calls), 2)
        self.assertEqual([len(params) for _, params in select_calls], [100, 2])
        self.assertEqual(existing_post_lookup_query_count(len(posts)), 2)

    def test_three_shared_sources_deduplicate_by_canonical_post_key(self) -> None:
        client = SqliteClient()
        munich_search = get_target("fmkorea-best-munich-search")
        bayern_search = get_target("fmkorea-best-bayern-search")
        board_target = get_target("fmkorea-bayern-board")
        checked_at = "2026-07-22T00:00:00+00:00"
        for target in (munich_search, bayern_search, board_target):
            upsert_source(client, target, checked_at)

        upsert_posts(
            client,
            munich_search,
            [
                {
                    **sample_post(1234),
                    "post_url": "https://www.fmkorea.com/1234?from=search",
                    "subject": "포텐",
                    "title": "first title",
                    "upvotes": 100,
                    "comments": 20,
                }
            ],
            checked_at,
        )
        upsert_posts(
            client,
            bayern_search,
            [
                {
                    **sample_post(1234),
                    "post_url": "https://www.fmkorea.com/1234?from=bayern-search",
                    "subject": "포텐 바이에른 검색",
                    "title": "second title",
                    "upvotes": 120,
                    "comments": 25,
                }
            ],
            "2026-07-22T00:30:00+00:00",
        )
        upsert_posts(
            client,
            board_target,
            [
                {
                    **sample_post(1234),
                    "post_url": "https://www.fmkorea.com/1234",
                    "subject": "바이에른",
                    "title": "latest title",
                    "upvotes": 150,
                    "comments": 30,
                }
            ],
            "2026-07-22T01:00:00+00:00",
        )

        rows = client.query(
            """
            SELECT source_key, archive_key, canonical_post_key, subject,
                   title, post_url, upvotes, comments
            FROM posts
            """
        )
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["source_key"], munich_search.key)
        self.assertEqual(rows[0]["archive_key"], "fmkorea-munich")
        self.assertEqual(rows[0]["canonical_post_key"], "fmkorea:1234")
        self.assertEqual(rows[0]["subject"], "포텐")
        self.assertEqual(rows[0]["title"], "latest title")
        self.assertEqual(rows[0]["post_url"], "https://www.fmkorea.com/1234")
        self.assertEqual(rows[0]["upvotes"], 150)
        self.assertEqual(rows[0]["comments"], 30)

    def test_new_upsert_repairs_a_legacy_null_canonical_key(self) -> None:
        client = SqliteClient()
        target = get_target("dcinside-singularity")
        checked_at = "2026-07-22T00:00:00+00:00"
        upsert_source(client, target, checked_at)
        client.query(
            """
            INSERT INTO posts (
              source_key, archive_key, external_post_id, post_url, subject,
              title, created_at, created_at_raw, upvotes, comments, fetched_at,
              first_seen_at, last_seen_at, qualifies_by
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                target.key,
                target.archive_key,
                "9876",
                "https://example.com/legacy",
                "기존",
                "legacy title",
                "2026-07-22T00:00:00Z",
                checked_at,
                4,
                0,
                checked_at,
                checked_at,
                checked_at,
                "upvotes",
            ],
        )

        upsert_posts(
            client,
            target,
            [{**sample_post(9876), "title": "repaired title"}],
            "2026-07-22T01:00:00+00:00",
        )

        rows = client.query(
            "SELECT canonical_post_key, title, subject FROM posts"
        )
        self.assertEqual(
            rows,
            [
                {
                    "canonical_post_key": "~s9876",
                    "title": "repaired title",
                    "subject": "기존",
                }
            ],
        )

    def test_finalizer_finds_existing_post_from_another_shared_source(self) -> None:
        client = SqliteClient()
        search_target = get_target("fmkorea-best-munich-search")
        board_target = get_target("fmkorea-bayern-board")
        checked_at = "2026-07-22T00:00:00+00:00"
        upsert_source(client, search_target, checked_at)
        upsert_source(client, board_target, checked_at)
        upsert_posts(client, search_target, [sample_post(4321)], checked_at)

        update_finalized_posts(
            client,
            board_target,
            [
                {
                    **sample_post(4321),
                    "upvotes": 0,
                    "comments": 0,
                    "qualifies_by": "none",
                }
            ],
            "2026-07-22T01:00:00+00:00",
        )

        self.assertEqual(
            client.query("SELECT upvotes, comments, qualifies_by FROM posts"),
            [{"upvotes": 0, "comments": 0, "qualifies_by": "none"}],
        )


if __name__ == "__main__":
    unittest.main()
