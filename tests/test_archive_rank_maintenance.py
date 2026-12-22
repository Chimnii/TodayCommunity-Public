import json
import os
import sqlite3
import unittest
from pathlib import Path
from unittest.mock import patch

from crawler.archive_rank import finish_rank_maintenance
from crawler.d1 import D1Client, D1RunBudget, split_sql_statements
from crawler.jobs.scan_new_posts import upsert_posts, upsert_source
from crawler.targets import get_target
from tests.test_scan_new_posts import sample_post


class RankMaintenanceWriterTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.addCleanup(self.db.close)
        self.db.executescript(Path("cloudflare/schema.sql").read_text(encoding="utf-8"))
        self.db.execute("""INSERT INTO sources(source_key,site_name,board_name,board_url)
                          VALUES ('fixture','Fixture','Fixture','https://fixture.invalid')""")
        self.db.commit()
        self.client = D1Client("account", "database", "fixture")
        self.fail_repack = False
        self.repack_requests = 0
        self.side_requests = 0
        self.post_insert = """INSERT INTO posts(source_key, external_post_id,title,post_url,created_at,created_at_raw,
          fetched_at,first_seen_at,last_seen_at,qualifies_by)
          VALUES ('fixture',?,'Fixture','https://fixture.invalid','2026-01-01T00:00:00Z','','','','','fixture')"""

    def _request(self, client, endpoint, payload):
        self.assertEqual(endpoint, "query")
        if client is not self.client:
            self.side_requests += 1
            self.assertEqual(client.timeout_seconds, 2)
            if "batch" in payload:
                self.repack_requests += 1
        replies = []
        with self.db:
            for item in payload.get("batch", [payload]):
                cursor = self.db.execute(item["sql"], item["params"])
                results = [dict(row) for row in cursor.fetchall()]
                if (client is not self.client and self.fail_repack and cursor.rowcount > 0
                        and "INSERT INTO archive_rank_boundaries" in item["sql"]):
                    raise RuntimeError("simulated separate maintenance transaction failure")
                replies.append({"success": True, "results": results,
                                "meta": {"rows_read": len(results), "rows_written": max(0, cursor.rowcount)}})
        return {"success": True, "result": replies}

    def _insert(self, start, stop):
        self.client.batch([(self.post_insert, [str(i)]) for i in range(start, stop)])

    def _rank(self):
        return self.db.execute("SELECT mode,revision FROM archive_rank_state").fetchone()

    def _seed_empty_directory(self):
        self.db.execute("UPDATE archive_rank_state SET mode='validating',groups_json=?",
                        (json.dumps({"g1_0": ["", -9007199254740991, {}]}),))
        self.db.execute("INSERT INTO archive_rank_groups(group_key,cells_json) VALUES ('g1_0',?)",
                        (json.dumps({"c0": ["", -9007199254740991, 0, {}]}),))
        self.db.execute("INSERT INTO archive_rank_boundaries VALUES ('',-9007199254740991,'g1_0','c0')")
        self.db.commit()

    def test_off_by_default_and_no_request_without_committed_writes(self):
        with patch.object(D1Client, "_request", autospec=True, side_effect=self._request):
            with patch.dict(os.environ, {"TC_ARCHIVE_RANK_MAINTENANCE": "1"}):
                self.assertIsNone(finish_rank_maintenance(self.client))
            with patch.dict(os.environ, {"TC_ARCHIVE_RANK_MAINTENANCE": "0"}):
                self._insert(0, 1)
                self.assertIsNone(finish_rank_maintenance(self.client))
                self.assertEqual(self.side_requests, 0)
            with patch.dict(os.environ, {"TC_ARCHIVE_RANK_MAINTENANCE": "1"}):
                self.assertEqual(finish_rank_maintenance(self.client)["status"], "off")
                self.assertEqual(self.side_requests, 1)
                self.assertEqual(self.repack_requests, 0)
            self.assertEqual(tuple(self._rank()), ("off", 0))

    def test_failed_repack_keeps_committed_posts_and_next_save_can_retry(self):
        self._seed_empty_directory()
        with patch.dict(os.environ, {"TC_ARCHIVE_RANK_MAINTENANCE": "1"}), patch.object(
            D1Client, "_request", autospec=True, side_effect=self._request
        ):
            self._insert(0, 8)
            self.assertEqual(finish_rank_maintenance(self.client)["status"], "idle")

            self._insert(8, 64)
            saved = self.client.usage_summary()
            revision = self._rank()["revision"]
            self.fail_repack = True
            failed = finish_rank_maintenance(self.client)
            self.assertEqual(failed["status"], "error")
            self.assertEqual(failed["d1_usage"]["failed_request_count"], 1)
            self.assertEqual(self.client.usage_summary(), saved)
            self.assertEqual(self._rank()["revision"], revision)
            self.assertEqual(self.db.execute("SELECT count(*) FROM posts").fetchone()[0], 64)
            self.assertEqual(self.db.execute("SELECT count(*) FROM archive_rank_build").fetchone()[0], 0)
            self.assertEqual(self.db.execute("SELECT count(*) FROM archive_rank_groups WHERE needs_work=1").fetchone()[0], 1)
            self.fail_repack = False
            self._insert(64, 65)
            self.assertEqual(finish_rank_maintenance(self.client)["status"], "repacked")
            self.assertEqual(self.repack_requests, 2)
            self.assertEqual(self.db.execute("SELECT count(*) FROM posts").fetchone()[0], 65)
            group_json = self.db.execute("SELECT groups_json FROM archive_rank_state").fetchone()[0]
            n = sum(sum(v[2].values()) for v in json.loads(group_json).values())
            self.assertEqual(n, 65)
            self.assertEqual(finish_rank_maintenance(self.client)["status"], "idle")

    def _boundaries(self):
        return [tuple(r) for r in self.db.execute(
            "SELECT * FROM archive_rank_boundaries ORDER BY lower_at, lower_id")]

    def _repack(self):
        with patch.dict(os.environ, {"TC_ARCHIVE_RANK_MAINTENANCE": "1"}), patch.object(
            D1Client, "_request", autospec=True, side_effect=self._request
        ):
            return finish_rank_maintenance(self.client)["status"]

    def _seed_group(self, size=512):
        self._seed_empty_directory()
        with patch.object(D1Client, "_request", autospec=True, side_effect=self._request):
            self._insert(0, size)
        self.assertEqual(self._repack(), "repacked")
        with patch.object(D1Client, "_request", autospec=True, side_effect=self._request):
            self._insert(size, size + 17)

    def test_append_only_split_keeps_prefix_and_retries_atomically(self):
        self._seed_group()
        edges = self._boundaries()
        self.assertEqual(len(edges), 32)
        before = self.db.execute("SELECT groups_json FROM archive_rank_state").fetchone()[0]
        revision = self._rank()["revision"]
        self.fail_repack = True
        self.assertEqual(self._repack(), "error")
        self.assertEqual(self._boundaries(), edges)
        self.assertEqual(self._rank()["revision"], revision)
        self.fail_repack = False
        self.assertEqual(self._repack(), "repacked")
        self.assertEqual(self._rank()["revision"], revision + 1)
        self.assertEqual(self.db.execute("SELECT groups_json FROM archive_rank_state").fetchone()[0], before)
        self.assertEqual(self._boundaries()[:32], edges)
        self.assertEqual([r[1] for r in self._boundaries()[32:]], [513, 529])
        cells = json.loads(self.db.execute("SELECT cells_json FROM archive_rank_groups").fetchone()[0])
        self.assertEqual([cells[f"c{i}"][2] for i in range(34)], [16] * 33 + [1])
        self.assertEqual(self._repack(), "idle")
        self.assertEqual(self.db.execute("SELECT count(*) FROM archive_rank_build").fetchone()[0], 0)

    def test_full_group_with_last_cell_overflow_still_splits_into_two_groups(self):
        self._seed_group(1024)
        key = self._boundaries()[0][2]
        self.assertEqual(self._repack(), "repacked")
        keys = {row[2] for row in self._boundaries()}
        self.assertNotIn(key, keys)
        self.assertEqual(len(keys), 2)
        self.assertEqual(len(self._boundaries()), 66)

    def test_scoped_repack_seeks_ties_and_counts_private_archives_across_group_edges(self):
        statements = split_sql_statements(Path("cloudflare/archive_rank_repack.sql").read_text(encoding="utf-8"))
        seeks = []
        for sql in statements:
            if "FROM posts" not in sql and "JOIN posts" not in sql:
                continue
            plan = self.db.execute("EXPLAIN QUERY PLAN " + sql, ["g1_0"])
            for row in plan:
                detail = row["detail"]
                self.assertNotIn("SCAN p ", detail)
                if "SEARCH p " in detail:
                    self.assertIn("idx_posts_order_created_at (archive_slot=? AND order_s", detail)
                    seeks.append(detail)
        self.assertEqual(len(seeks), 7)
        self.assertTrue(any("order_id>? AND order_id<?" in seek for seek in seeks))
        self._seed_empty_directory()
        seed = """INSERT INTO posts(source_key,archive_key,external_post_id,title,post_url,created_at,
                                   created_at_raw,fetched_at,first_seen_at,last_seen_at,qualifies_by)
            WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<2096)
            SELECT 'fixture', CASE n%3 WHEN 0 THEN 'dcinside-zeus-pride'
                   WHEN 1 THEN 'dcinside-singularity' ELSE 'dcinside-agent-stack' END,
                   n,'title','url','2026-12-16T00:00:00Z','','','','','test' FROM seq"""
        with patch.object(D1Client, "_request", autospec=True, side_effect=self._request):
            self.client.execute(seed)
        self.assertEqual(self._repack(), "repacked")
        self.db.execute("UPDATE posts SET status='hidden' WHERE id BETWEEN 1041 AND 1051")
        self.db.commit()
        self.assertEqual(self._repack(), "repacked")
        self.assertEqual(self._rank()["mode"], "validating")
        cells = {row[0]: json.loads(row[1]) for row in
                 self.db.execute("SELECT group_key,cells_json FROM archive_rank_groups")}
        edges = self._boundaries()
        self.assertEqual(len(cells), 3)
        for i, (date, post_id, group_key, slot) in enumerate(edges):
            end = edges[i + 1][1] if i + 1 < len(edges) else 2100
            counts = dict(self.db.execute("""SELECT 'a'||hex(archive_key),count(*) FROM posts
                WHERE status='active' AND id>=? AND id<? GROUP BY archive_key""", [post_id, end]))
            self.assertEqual(cells[group_key][slot], [date, post_id, sum(counts.values()), counts])

    def test_undersized_interior_cell_requires_full_repack_even_if_last_cell_is_large(self):
        self._seed_group()
        key = self._boundaries()[0][2]
        self.db.execute("UPDATE posts SET status='hidden' WHERE id BETWEEN 17 AND 25")
        self.db.commit()
        self.assertEqual(self._repack(), "repacked")
        self.assertNotIn(key, {row[2] for row in self._boundaries()})
        self.assertEqual(self._boundaries()[1][1], 26)
        self.assertEqual(self._rank()["mode"], "validating")

    def test_inconsistent_prefix_counts_cannot_be_masked_by_splitting_the_newest_cell(self):
        self._seed_group()
        self.db.execute("UPDATE archive_rank_groups SET cells_json=json_set(cells_json,'$.c3[2]',15)")
        self.db.commit()
        self.assertEqual(self._repack(), "off")
        self.assertEqual(self._rank()["mode"], "off")
        self.assertEqual(self.db.execute("SELECT count(*) FROM posts").fetchone()[0], 529)

    def test_collection_budget_skips_optional_work_without_a_second_request(self):
        self._seed_empty_directory()
        self.client = D1Client("account", "database", "fixture", run_budget=D1RunBudget(20000, 2000))
        with patch.dict(os.environ, {"TC_ARCHIVE_RANK_MAINTENANCE": "1"}), patch.object(
            D1Client, "_request", autospec=True, side_effect=self._request
        ):
            self._insert(0, 1)
            self.assertEqual(finish_rank_maintenance(self.client)["status"], "collection_budget")
            self.assertIsNone(self.client.budget_status()["stop_reason"])
            self.assertEqual(self.side_requests, 0)

    def test_inconsistent_work_closes_the_directory_without_rewriting_posts(self):
        self._seed_empty_directory()
        with patch.dict(os.environ, {"TC_ARCHIVE_RANK_MAINTENANCE": "1"}), patch.object(
            D1Client, "_request", autospec=True, side_effect=self._request
        ):
            self._insert(0, 35)
            self.db.execute("UPDATE archive_rank_groups SET cells_json=json_set(cells_json,'$.c0[2]',34)")
            self.db.commit()
            self.assertEqual(finish_rank_maintenance(self.client)["status"], "off")
            self.assertEqual(self._rank()["mode"], "off")
            self.assertEqual(self.db.execute("SELECT count(*) FROM posts").fetchone()[0], 35)

    def test_real_community_writer_commits_batches_before_repack_and_keeps_stats(self):
        target = get_target("dcinside-singularity")
        stamp = "2026-07-20T00:00:00Z"
        self._seed_empty_directory()
        with patch.dict(os.environ, {"TC_ARCHIVE_RANK_MAINTENANCE": "1"}), patch.object(
            D1Client, "_request", autospec=True, side_effect=self._request
        ):
            upsert_source(self.client, target, stamp)
            upsert_posts(self.client, target, [sample_post(i) for i in range(1, 66)], stamp)
            current = self.client.query("SELECT active_post_count FROM archive_stats WHERE archive_key=?",
                                        [target.archive_key])
            self.assertEqual(current, [{"active_post_count": 65}])
            self.assertEqual(self.side_requests, 0)
            self.assertEqual(finish_rank_maintenance(self.client)["status"], "repacked")
            self.assertEqual(self.repack_requests, 1)
            self.assertEqual(self.client.query("SELECT COUNT(*) AS n FROM posts"), [{"n": 65}])
            self.assertEqual(self.client.query("SELECT COUNT(*) AS n FROM archive_rank_boundaries"), [{"n": 5}])

    def test_inline_trigger_failure_rolls_back_the_post_until_rank_is_turned_off(self):
        self._seed_empty_directory()
        self.db.executescript("""
            CREATE TRIGGER test_reject_rank_update BEFORE UPDATE ON archive_rank_groups
            BEGIN SELECT RAISE(ABORT, 'synthetic rank write failure'); END;
        """)
        with patch.object(D1Client, "_request", autospec=True, side_effect=self._request):
            with self.assertRaises(sqlite3.IntegrityError):
                self._insert(0, 1)
            self.assertEqual(self.client.query("SELECT count(*) AS n FROM posts"), [{"n": 0}])
            self.client.execute("UPDATE archive_rank_state SET mode='off', revision=revision+1")
            self._insert(0, 1)
            self.assertEqual(self.client.query("SELECT count(*) AS n FROM posts"), [{"n": 1}])
