"""Exercise each upgrade on a populated database, including intervening writes."""
import sqlite3
import unittest
from pathlib import Path

from crawler.d1 import split_sql_statements


MIGRATIONS = Path(__file__).resolve().parents[1] / "cloudflare" / "migrations"
STEPS = ("056_archive_order_time", "057_archive_order_upvotes", "058_archive_order_comments")
SORTS = ("created_at", "upvotes", "comments")
ARCHIVES = (
    "dcinside-singularity", "dcinside-agent-stack", "game-news", "dcinside-zeus-pride",
    "ai-practice", "fmkorea-munich", "new-board", "0", "1", "01",
)
TIMES = (
    "1969-12-31T23:59:59Z", "1970-01-01T00:00:00Z", "2026-12-18T05:59:59Z",
    "U001797573600", "U001797573600", "U001797573601", "U253402300799",
)


def statements(step):
    return split_sql_statements((MIGRATIONS / (step + ".sql")).read_text(encoding="utf-8"))


class ArchiveOrderMigrationTests(unittest.TestCase):
    def setUp(self):
        db = self.db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.executescript("""
            CREATE TABLE archives(archive_key TEXT PRIMARY KEY);
            CREATE TABLE posts(
                id INTEGER PRIMARY KEY AUTOINCREMENT, archive_key TEXT NOT NULL,
                created_at TEXT NOT NULL, upvotes INTEGER NOT NULL, comments INTEGER NOT NULL,
                status TEXT NOT NULL, UNIQUE(archive_key,id)
            );
        """)
        db.executescript((MIGRATIONS / "014_archive_keyset_indexes.sql").read_text(encoding="utf-8"))
        db.executescript((MIGRATIONS / "048_post_time_keys.sql").read_text(encoding="utf-8"))
        db.executemany("INSERT INTO archives VALUES(?)", [(key,) for key in ARCHIVES])
        for key in ARCHIVES:
            db.executemany("INSERT INTO posts VALUES(NULL,?,?,?,?,?)",
                           [(key, stamp, i % 3, i % 4, "hidden" if i % 15 == 0 else "active")
                            for i, stamp in enumerate(TIMES * 5)])
        db.commit()

    def apply(self, step, *, fail=False):
        with self.db:
            self.db.execute("BEGIN")
            for sql in statements(step):
                self.db.execute(sql)
            if fail:
                self.db.execute("INSERT INTO archives(archive_key) VALUES('0')")

    def original_rows(self):
        return self.db.execute(
            "SELECT id,archive_key,created_at,upvotes,comments,status FROM posts ORDER BY id"
        ).fetchall()

    def check_order(self, sort):
        metric = "" if sort == "created_at" else sort + " DESC, "
        for key in ARCHIVES:
            originals = self.db.execute(f"""
                SELECT id FROM posts INDEXED BY idx_posts_archive_{sort}
                WHERE archive_key=? AND status='active'
                ORDER BY {metric}created_at DESC, id DESC
            """, [key]).fetchall()
            # Deliberately omit the residual key check to catch slot collisions.
            sql = f"""
                SELECT id FROM posts INDEXED BY idx_posts_order_{sort}
                WHERE archive_slot=(SELECT archive_slot FROM archives WHERE archive_key=?)
                  AND status='active' ORDER BY {metric}order_s DESC, order_id DESC
            """
            self.assertEqual(self.db.execute(sql, [key]).fetchall(), originals)
            details = " ".join(r[-1] for r in self.db.execute("EXPLAIN QUERY PLAN " + sql, [key]))
            self.assertIn("SEARCH posts USING INDEX idx_posts_order_" + sort, details)
            self.assertNotIn("TEMP B-TREE", details)

    def test_build_one_at_a_time_keeps_old_readers_and_intervening_writes(self):
        for i, step in enumerate(STEPS):
            before = self.original_rows()
            self.apply(step)
            self.assertEqual(self.original_rows(), before)
            self.assertEqual(self.db.execute("SELECT COUNT(DISTINCT archive_slot) FROM archives").fetchone()[0],
                             len(ARCHIVES))
            self.assertEqual([r[1] for r in self.db.execute("PRAGMA table_xinfo(posts)") if r[6] == 2],
                             ["archive_slot", "order_s", "order_id"])
            new = {r[1] for r in self.db.execute("PRAGMA index_list(posts)") if r[1].startswith("idx_posts_order_")}
            self.assertEqual(new, {"idx_posts_order_" + sort for sort in SORTS[:i+1]})
            self.db.execute("UPDATE posts SET status='hidden' WHERE id=?", [2 + i])
            self.db.execute("UPDATE posts SET status='active',comments=9,upvotes=8 WHERE id=?", [1 + i])
            self.db.execute("UPDATE posts SET created_at='U001797573600',archive_key=? WHERE id=?", [ARCHIVES[i+1], 10+i])
            self.db.execute("INSERT INTO posts VALUES(NULL,?,'U001797573600',0,0,'active')", [ARCHIVES[i]])
            self.db.commit()
            for sort in SORTS[:i+1]:
                self.check_order(sort)
            self.assertEqual(self.db.execute("PRAGMA integrity_check").fetchone(), ("ok",))

    def test_retire_only_after_all_replacements_and_match_the_bootstrap_schema(self):
        retire = "059_retire_archive_order"
        for step in STEPS:
            with self.assertRaises(sqlite3.OperationalError):
                self.apply(retire)
            self.apply(step)
        with self.assertRaises(sqlite3.IntegrityError):
            self.apply(retire, fail=True)
        for sort in SORTS:
            self.check_order(sort)
        before = self.original_rows()
        self.apply(retire)
        self.assertEqual(self.original_rows(), before)
        self.assertEqual(self.db.execute("PRAGMA integrity_check").fetchone(), ("ok",))
        bootstrap = sqlite3.connect(":memory:")
        self.addCleanup(bootstrap.close)
        bootstrap.executescript((MIGRATIONS.parent / "schema.sql").read_text(encoding="utf-8"))

        def indexes(db):
            return {name: " ".join(sql.split()) for name, sql in db.execute(
                "SELECT name,sql FROM sqlite_schema WHERE name GLOB 'idx_posts_order_*' "
                "OR name IN ('idx_posts_archive_created_at','idx_posts_archive_upvotes','idx_posts_archive_comments')"
            )}

        self.assertEqual(set(indexes(self.db)), {"idx_posts_order_" + sort for sort in SORTS})
        self.assertEqual(indexes(self.db), indexes(bootstrap))
        for table in ("archives", "posts"):
            def generated(db):
                return [(r[1], r[2], r[6]) for r in db.execute(f"PRAGMA table_xinfo({table})") if r[6]]
            self.assertEqual(generated(self.db), generated(bootstrap))

    def test_failed_batch_is_recoverable_and_cannot_be_applied_out_of_order(self):
        for step in STEPS[1:]:
            with self.assertRaises(sqlite3.OperationalError):
                self.apply(step)
        for step in STEPS:
            before = self.db.execute("SELECT sql FROM sqlite_schema ORDER BY name").fetchall()
            with self.assertRaises(sqlite3.IntegrityError):
                self.apply(step, fail=True)
            self.assertEqual(self.db.execute("SELECT sql FROM sqlite_schema ORDER BY name").fetchall(), before)
            self.apply(step)
            with self.assertRaises(sqlite3.OperationalError):
                self.apply(step)
