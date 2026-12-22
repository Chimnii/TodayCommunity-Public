import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { publicationClock, seedAiInclude } from "./helpers/ai-first-publication.mjs";

import { onRequestGet } from "../functions/api/archive.js";
const schema = await readFile(new URL("../cloudflare/schema.sql", import.meta.url), "utf8");

function fixture(count = 1200) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(schema);
  sqlite.exec("INSERT INTO sources(source_key,archive_key,site_name,board_name,board_url,min_upvotes,min_comments) VALUES('fixture','dcinside-singularity','fixture','fixture','https://example.com',0,0)");
  const insert = sqlite.prepare(`INSERT INTO posts (
    id, source_key, archive_key, external_post_id, canonical_post_key, title, post_url,
    created_at, created_at_raw, fetched_at, first_seen_at, last_seen_at, qualifies_by, upvotes, comments
  ) VALUES (?, 'fixture', 'dcinside-singularity', ?, ?, ?, 'https://example.com',
    '2026-09-05T00:00:00Z', '2026-09-05T00:00:00Z', '2026-09-05T00:00:00Z', '2026-09-05T00:00:00Z',
    '2026-09-05T00:00:00Z', 'fixture', ?, ?)`);
  sqlite.exec("BEGIN");
  for (let i = 1; i <= count; i += 1) insert.run(i, String(i), String(i), i % 97 === 0 ? "needle" : "post", i % 7, i % 5);
  sqlite.prepare("UPDATE archive_stats SET active_post_count=? WHERE archive_key='dcinside-singularity'").run(count);
  sqlite.exec("COMMIT");
  const queries = [];
  const prepare = (sql, values = []) => ({
    bind(...args) { return prepare(sql, args); },
    async all() {
      // D1 numbered placeholders are named parameters in node:sqlite.
      const numbered = sql.match(/\?\d+/g);
      const args = numbered ? [Object.fromEntries(numbered.map(key => [key, values[Number(key.slice(1)) - 1]]))] : values;
      const results = sqlite.prepare(sql).all(...args).map((row) => ({ ...row }));
      queries.push({ sql, values, rows: results.length });
      // SQLite cannot measure D1 billed rows: deliberately omit those metrics.
      return { results };
    },
  });
  const db = { prepare, batch: (items) => Promise.all(items.map((item) => item.all())) };
  return { sqlite, db, queries };
}

async function request(data, params, headers = {}) {
  const response = await onRequestGet({ request: new Request(`https://example.com/api/archive?${params}`, { headers }), env: { DB: data.db } });
  const body = await response.json();
  assert.equal(response.status, 200, body.error);
  return { response, body };
}

test("retiring Zeus hides its preserved rows and metadata from direct and combined archives", async () => {
  const data = fixture(3);
  try {
    data.sqlite.exec(`UPDATE archives SET is_public=1 WHERE archive_key='dcinside-zeus-pride';
      INSERT INTO sources(source_key,archive_key,site_name,board_name,board_url)
        VALUES('dcinside-zeus-pride','dcinside-zeus-pride','dcinside','Zeus','https://example.com');
      UPDATE posts SET archive_key='dcinside-zeus-pride',source_key='dcinside-zeus-pride' WHERE id=3;
      UPDATE archive_stats SET active_post_count=2 WHERE archive_key='dcinside-singularity';
      UPDATE archive_stats SET active_post_count=1 WHERE archive_key='dcinside-zeus-pride'`);
    assert.equal((await request(data, "target=dcinside-zeus-pride")).body.posts.length, 1);
    const migration = await readFile(new URL("../cloudflare/migrations/019_retire_zeus_pride_archive.sql", import.meta.url), "utf8");
    data.sqlite.exec(migration);
    const retired = await onRequestGet({
      request: new Request("https://example.com/api/archive?target=dcinside-zeus-pride"),
      env: { DB: data.db },
    });
    assert.equal(retired.status, 400);
    assert.equal((await retired.json()).error, "Unknown archive target.");
    for (const params of ["target=all", "target=all&q=post", "target=dcinside-singularity"]) {
      const { body } = await request(data, params);
      assert.ok(body.posts.every(row => row.archive_key !== "dcinside-zeus-pride"));
      assert.ok(body.archives.every(row => row.archive_key !== "dcinside-zeus-pride"));
      assert.ok(body.sources.every(row => row.archive_key !== "dcinside-zeus-pride"));
      assert.equal(body.summary.total_posts, 2);
    }
    assert.equal(data.sqlite.prepare("SELECT count(*) AS n FROM posts").get().n, 3);
  } finally { data.sqlite.close(); }
});

test("real SQL traverses tied keys both ways without gaps or duplicates for every sort", async () => {
  const data = fixture();
  try {
    for (const sort of ["created_at", "upvotes", "comments"]) {
      const params = new URLSearchParams({ q: "post", sort, page_size: "30" });
      const expected = data.sqlite.prepare(`SELECT external_post_id FROM posts WHERE title='post' ORDER BY ${sort} DESC, ${sort === "created_at" ? "" : "created_at DESC,"} id DESC`).all().map((row) => row.external_post_id);
      let page = (await request(data, params)).body;
      const collected = [];
      for (let step = 0; step < 60; step += 1) {
        assert.ok(page.posts.every(row => !["order_s", "order_id", "archive_slot"].some(key => Object.hasOwn(row, key))));
        collected.push(...page.posts.map((row) => row.external_post_id));
        if (!page.pagination.has_next) break;
        const prior = page;
        params.set("cursor", page.pagination.next_cursor);
        page = (await request(data, params)).body;
        const back = new URLSearchParams(params);
        back.set("cursor", page.pagination.previous_cursor);
        const previous = (await request(data, back)).body;
        assert.deepEqual(previous.posts, prior.posts);
      }
      assert.deepEqual(collected, expected);
    }
    for (const query of data.queries.filter((item) => item.sql.includes("WITH candidates"))) {
      assert.ok(query.rows <= 512);
      assert.doesNotMatch(query.sql, /OFFSET/i);
    }
  } finally { data.sqlite.close(); }
});

test("more than five public archives share one limit and keep cursor ties", async t => {
  const data = fixture(900);
  t.after(() => data.sqlite.close());
  const { sqlite } = data;
  sqlite.exec(`
    INSERT INTO archives(archive_key, display_name, display_order)
      VALUES ('0', 'Zero', 50), ('01', 'One', 60), ('new-board', 'New', 70);
    INSERT INTO archive_stats(archive_key) VALUES ('0'), ('01'), ('new-board');
    UPDATE posts SET archive_key = CASE id % 5
      WHEN 1 THEN '0' WHEN 2 THEN '01' WHEN 3 THEN 'new-board'
      WHEN 4 THEN 'dcinside-zeus-pride' ELSE archive_key END;
    UPDATE archive_stats SET active_post_count =
      (SELECT COUNT(*) FROM posts WHERE archive_key = archive_stats.archive_key);
  `);
  for (const sort of ["created_at", "upvotes", "comments"]) {
    const metric = sort === "created_at" ? "" : `${sort} DESC,`;
    for (const query of ["", "post"]) {
      const expected = sqlite.prepare(`SELECT id FROM posts p JOIN archives a USING(archive_key)
        WHERE a.is_public = 1 AND p.status = 'active' AND p.title LIKE ?
        ORDER BY ${metric}p.created_at DESC, p.id DESC LIMIT 60`).all(`%${query}%`);
      const params = new URLSearchParams({ target: "all", sort, q: query, page_size: "30" });
      const first = (await request(data, params)).body;
      params.set("cursor", first.pagination.next_cursor);
      const next = (await request(data, params)).body;
      assert.deepEqual([...first.posts, ...next.posts].map(p => p.post_id), expected.map(p => p.id));
      params.set("cursor", next.pagination.previous_cursor);
      assert.deepEqual((await request(data, params)).body.posts, first.posts);
    }
  }
  const merged = data.queries.filter(q => q.sql.includes("FROM posts INDEXED BY idx_posts_order_"));
  assert.equal(merged.length, 18);
  for (const {sql} of merged) {
    assert.equal(sql.match(/SELECT \* FROM \(SELECT archive_key/g)?.length, 2);
    assert.equal(sql.match(/LIMIT \d+/g)?.length, 1);
    assert.doesNotMatch(sql, /OFFSET/i);
  }
});

test("combined text search merges archive indexes into one shared window", async (t) => {
  const data = fixture(1800);
  t.after(() => data.sqlite.close());
  data.sqlite.exec("UPDATE posts SET archive_key='game-news' WHERE id % 2 = 0");
  const { body } = await request(data, "target=all&q=needle");
  const expected = data.sqlite.prepare(`SELECT external_post_id FROM
    (SELECT * FROM posts ORDER BY created_at DESC,id DESC LIMIT 512)
    WHERE title='needle' ORDER BY created_at DESC,id DESC`).all();
  assert.deepEqual(body.posts.map(row => row.external_post_id), expected.map(row => row.external_post_id));
  const statement = data.queries.find(entry => entry.sql.includes("WITH candidates"));
  const plan = data.sqlite.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...statement.values);
  assert.ok(plan.some(step => step.detail.includes("MERGE (UNION ALL)")));
  assert.doesNotMatch(statement.sql, /AS MATERIALIZED|OFFSET/iu);
  assert.equal(statement.rows, 512);
});

test("one filtered seek returns exactly the ordinary Next windows, including skipped sparse windows", async t => {
  const data = fixture(3400);
  t.after(() => data.sqlite.close());
  data.sqlite.exec(`UPDATE posts SET archive_key='game-news' WHERE id % 3=0;
    UPDATE posts SET status='hidden' WHERE id % 11=0;`);
  for (const filters of ["q=post", "q=needle", "q=missing", "q=post&sort=upvotes",
    "min_comments=4&sort=comments", "min_comments=2&min_upvotes=5", "min_upvotes=999",
    "q=needle&target=all&exclude_archive=game-news", "q=post&target=all",
    "q=needle&target=all&sort=upvotes", "q=needle&target=all&sort=comments"]) {
    for (const size of [20, 100]) {
      const params = new URLSearchParams(`view=list&page_size=${size}&${filters}`);
      const pages = [null];
      const cursors = {};
      for (let page = 1; page <= 5; page++) {
        const { body } = await request(data, params);
        pages.push(body);
        if (!body.pagination.has_next) break;
        cursors[page + 1] = body.pagination.next_cursor;
        params.set("cursor", cursors[page + 1]);
      }
      for (const start of [1, 2]) {
        if (start === 2 && !cursors[2]) continue;
        if (start === 1) params.delete("cursor"); else params.set("cursor", cursors[start]);
        params.set("seek", "5");
        data.queries.length = 0;
        const { body } = await request(data, params);
        const { seek_cursors: starts, ...pagination } = body.pagination;
        assert.deepEqual({ ...body, pagination }, pages.at(-1), filters);
        for (let page = start + 1; page < pages.length; page++) assert.equal(starts[page], cursors[page]);
        const scans = data.queries.filter(row => row.sql.includes("WITH candidates"));
        assert.ok(scans.length >= 1 && scans.length <= 6);
        assert.ok(scans.every(row => !/AS MATERIALIZED|OFFSET/iu.test(row.sql)));
        assert.ok(scans.reduce((n, q) => n + q.rows, 0) <= (6 - start) * 512);
        if (filters === "q=post" && size === 20) assert.equal(scans.length, 1);
      }
    }
  }
});

test("numeric probes stop early when full, resume sparse scans and reverse across ties", async t => {
  const data = fixture(1200);
  t.after(() => data.sqlite.close());
  const params = new URLSearchParams({ min_upvotes: "1", page_size: "30", sort: "comments", view: "list" });
  const first = (await request(data, params)).body;
  assert.equal(data.queries.find(r => r.sql.includes("WITH candidates")).rows, 96);
  params.set("cursor", first.pagination.next_cursor);
  const second = (await request(data, params)).body;
  params.set("cursor", second.pagination.previous_cursor);
  assert.deepEqual((await request(data, params)).body.posts, first.posts);
  data.queries.length = 0;
  const empty = (await request(data, "min_comments=999&view=list")).body;
  assert.equal(empty.posts.length, 0);
  assert.equal(empty.pagination.has_next, true);
  assert.deepEqual(data.queries.filter(r => r.sql.includes("WITH candidates")).map(r => r.rows), [96, 416]);
});

test("filtered seek rejects reverse cursors and out-of-range jumps before DB and partitions edge keys", async t => {
  const data = fixture(1024);
  t.after(() => data.sqlite.close());
  const original = globalThis.caches;
  t.after(() => { globalThis.caches = original; });
  const cache = new Map();
  globalThis.caches = { default: { async match(key) { return cache.get(key.url)?.clone(); },
    async put(key, value) { cache.set(key.url, value.clone()); } } };
  const base = "q=missing&view=list";
  const { body: jump } = await request(data, base + "&seek=5");
  assert.equal(jump.pagination.page, 3);
  assert.equal(jump.pagination.has_next, false);
  assert.ok(jump.pagination.previous_cursor);
  assert.equal((await request(data, base)).body.pagination.page, 1);
  assert.equal((await request(data, base + "&seek=2")).body.pagination.page, 2);
  assert.equal((await request(data, base + "&seek=5")).response.headers.get("x-tc-cache"), "hit");
  const previous = new URLSearchParams({ cursor: jump.pagination.previous_cursor, q: "missing", view: "list" });
  assert.equal((await request(data, previous)).body.pagination.page, 2);
  data.queries.length = 0;
  for (const path of ["view=list&seek=5", "q=test&seek=4", base + "&seek=1", base + "&seek=6",
    base + "&seek=10", base + "&seek=2.2", previous + "&seek=5"]) {
    const response = await onRequestGet({ request: new Request("https://example.com/api/archive?" + path), env: { DB: data.db } });
    assert.equal(response.status, 400, path);
  }
  assert.equal(data.queries.length, 0);
});

test("empty sparse windows remain navigable and never report an exhausted search early", async () => {
  const data = fixture();
  try {
    data.sqlite.exec("UPDATE posts SET title=CASE WHEN id=1 THEN 'rare' ELSE 'post' END");
    const params = new URLSearchParams({ q: "rare" });
    let page = (await request(data, params)).body;
    assert.equal(page.posts.length, 0);
    assert.equal(page.pagination.has_next, true);
    params.set("cursor", page.pagination.next_cursor);
    page = (await request(data, params)).body;
    assert.equal(page.posts.length, 0);
    assert.equal(page.pagination.has_previous, true);
    assert.equal(page.pagination.has_next, true);
    const back = new URLSearchParams(params);
    back.set("cursor", page.pagination.previous_cursor);
    const previous = (await request(data, back)).body;
    assert.equal(previous.pagination.page, 1);
    assert.equal(previous.posts.length, 0);
    params.set("cursor", page.pagination.next_cursor);
    page = (await request(data, params)).body;
    assert.deepEqual(page.posts.map((row) => row.external_post_id), ["1"]);
    assert.equal(page.pagination.has_next, false);
  } finally { data.sqlite.close(); }
});

test("large archives offer first/last and bounded adjacent navigation, rejecting deep offset jumps", async () => {
  const data = fixture(5005);
  try {
    const first = (await request(data, new URLSearchParams())).body;
    assert.equal(first.pagination.mode, "sequential");
    const next = (await request(data, new URLSearchParams({ cursor: first.pagination.next_cursor }))).body;
    assert.equal(next.posts[0].external_post_id, "4975");
    const last = (await request(data, new URLSearchParams({ page: "999999" }))).body;
    assert.equal(last.pagination.page, 167);
    assert.equal(last.posts.length, 25);
    assert.equal(last.posts.at(-1).external_post_id, "1");
    assert.equal(last.pagination.has_next, false);
    const prior = (await request(data, new URLSearchParams({ cursor: last.pagination.previous_cursor }))).body;
    assert.deepEqual(prior.posts.map((row) => Number(row.external_post_id)), Array.from({ length: 30 }, (_, i) => 55 - i));
    const response = await onRequestGet({ request: new Request("https://example.com/api/archive?page=80"), env: { DB: data.db } });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "deep_page_requires_cursor");
    assert.ok(data.queries.filter((item) => item.sql.includes("WITH candidates")).every((item) => item.rows <= 31));
  } finally { data.sqlite.close(); }
});

test("an exactly exhausted empty window can navigate back using its original boundary", async () => {
  const data = fixture(1024);
  try {
    const params = new URLSearchParams({ q: "absent" });
    let page = (await request(data, params)).body;
    for (let i = 0; i < 2; i += 1) {
      params.set("cursor", page.pagination.next_cursor);
      page = (await request(data, params)).body;
    }
    assert.equal(page.pagination.page, 3);
    assert.equal(page.pagination.has_next, false);
    assert.equal(page.pagination.has_previous, true);
    assert.ok(page.pagination.previous_cursor);
    params.set("cursor", page.pagination.previous_cursor);
    const previous = (await request(data, params)).body;
    assert.equal(previous.pagination.page, 2);
    assert.equal(previous.pagination.has_previous, true);
    assert.equal(previous.pagination.has_next, true);
  } finally { data.sqlite.close(); }
});

test("changing page size invalidates the cursor before querying D1", async () => {
  const data = fixture();
  try {
    const first = (await request(data, new URLSearchParams({ q: "post", page_size: "30" }))).body;
    const count = data.queries.length;
    const params = new URLSearchParams({ q: "post", page_size: "100", cursor: first.pagination.next_cursor });
    const response = await onRequestGet({ request: new Request(`https://example.com/api/archive?${params}`), env: { DB: data.db } });
    assert.equal(response.status, 400);
    assert.equal(data.queries.length, count);
  } finally { data.sqlite.close(); }
});

test("small numbered last page reverses from the tail with a bounded offset", async () => {
  const data = fixture(95);
  try {
    const page = (await request(data, new URLSearchParams({ page: "4" }))).body;
    assert.equal(page.pagination.mode, "numbered");
    assert.deepEqual(page.posts.map((row) => Number(row.external_post_id)), [5, 4, 3, 2, 1]);
    const sql = data.queries.find((item) => item.sql.includes("id AS cursor_id"));
    assert.match(sql.sql, /ORDER BY order_s ASC, order_id ASC/);
    assert.deepEqual(sql.values.slice(-2), [5, 0]);
  } finally { data.sqlite.close(); }
});

test("all archive scans never expose private, hidden, or excluded candidates", async () => {
  const data = fixture(1200);
  try {
    data.sqlite.exec("UPDATE posts SET status='hidden' WHERE id%3=0; UPDATE archives SET is_public=0 WHERE archive_key='dcinside-agent-stack'; UPDATE posts SET archive_key='dcinside-agent-stack' WHERE id%3=1");
    const params = new URLSearchParams({ target: "all", page_size: "100" });
    let page = (await request(data, params)).body;
    const ids = [];
    for (let i = 0; i < 10; i += 1) {
      ids.push(...page.posts.map((row) => Number(row.external_post_id)));
      assert.ok(page.posts.every((row) => row.status === "active" && row.archive_key === "dcinside-singularity"));
      if (!page.pagination.has_next) break;
      params.set("cursor", page.pagination.next_cursor);
      page = (await request(data, params)).body;
    }
    assert.deepEqual(ids, Array.from({ length: 400 }, (_, i) => 1199 - i * 3));
    const excluded = (await request(data, new URLSearchParams({ target: "all", exclude_archive: "dcinside-singularity" }))).body;
    assert.equal(excluded.posts.length, 0);
    assert.equal(excluded.pagination.has_next, false);
  } finally { data.sqlite.close(); }
});

test("archive privacy changes after metadata lookup cannot expose posts or cursor boundaries", async (t) => {
  for (const [name, count, params] of [
    ["all filtered", 600, { target: "all", q: "post" }],
    ["all unfiltered", 600, { target: "all" }],
    ["single filtered", 600, { q: "post" }],
    ["single numbered", 600, {}],
    ["single large", 5001, {}],
  ]) {
    await t.test(name, async () => {
      const data = fixture(count);
      const originalPrepare = data.db.prepare;
      data.db.prepare = (sql) => {
        const statement = originalPrepare(sql);
        if (!sql.includes("COALESCE(stats.stats_version")) return statement;
        return {
          ...statement,
          async all() {
            const result = await statement.all();
            data.sqlite.exec("UPDATE archives SET is_public=0 WHERE archive_key='dcinside-singularity'");
            return result;
          },
        };
      };
      try {
        const page = (await request(data, new URLSearchParams(params))).body;
        assert.equal(page.posts.length, 0);
        assert.equal(page.pagination.previous_cursor, null);
        assert.equal(page.pagination.next_cursor, null);
        if (page.pagination.mode === "sequential") {
          assert.equal(page.pagination.has_next, false);
        }
      } finally { data.sqlite.close(); }
    });
  }
});

test("LIKE byte limits include escaping and return a clear input error before D1", async () => {
  for (const [text, valid] of [["가".repeat(16), true], ["가".repeat(17), false], ["😀".repeat(12), true], ["😀".repeat(13), false], ["%".repeat(24), true], ["%".repeat(25), false], ["_".repeat(25), false], ["\\".repeat(25), false], ["x".repeat(49), false]]) {
    const data = fixture(1);
    try {
      const params = new URLSearchParams({ q: text });
      const response = await onRequestGet({ request: new Request(`https://example.com/api/archive?${params}`), env: { DB: data.db } });
      assert.equal(response.status, valid ? 200 : 400, text);
      if (!valid) {
        assert.equal((await response.json()).code, "search_too_long");
        assert.equal(data.queries.length, 0);
      }
    } finally { data.sqlite.close(); }
  }
});

test("public owner responses share cache; refresh bypasses cached data without logging secrets", async () => {
  const data = fixture(5);
  const originalCaches = globalThis.caches;
  const originalLog = console.log;
  const logs = [];
  const cache = new Map();
  globalThis.caches = { default: {
    async match(key) { return cache.get(key.url)?.clone(); },
    async put(key, value) { cache.set(key.url, value.clone()); },
  } };
  console.log = (value) => logs.push(JSON.parse(value));
  try {
    await request(data, "");
    const count = data.queries.length;
    const owner = await request(data, "", { cookie: "__Host-tc_authenticated=secret-value" });
    assert.equal(owner.response.headers.get("x-tc-cache"), "hit");
    assert.equal(data.queries.length, count);
    data.sqlite.exec("UPDATE posts SET status='hidden' WHERE id=5");
    const refreshed = await request(data, "", { "x-tc-refresh": "1", cookie: "__Host-tc_authenticated=secret-value" });
    assert.equal(refreshed.response.headers.get("cache-control"), "no-store");
    assert.equal(refreshed.body.posts[0].external_post_id, "4");
    assert.ok(data.queries.length > count);
    assert.equal(JSON.stringify(logs).includes("secret-value"), false);
    assert.deepEqual(logs.map((item) => item.d1_api_usage.cache), ["miss", "hit", "bypass"]);
    assert.ok(logs[0].d1_api_usage.incomplete_meta > 0);
  } finally { globalThis.caches = originalCaches; console.log = originalLog; data.sqlite.close(); }
});


test("quick pages 1-5 match exact order and continue to page 6 with a reversible cursor", async () => {
  const data = fixture(6000);
  try {
    for (const target of ["dcinside-singularity", "all"]) {
      for (const sort of ["created_at", "upvotes", "comments"]) {
        const expected = data.sqlite.prepare(`SELECT external_post_id FROM posts ORDER BY ${sort} DESC, ${sort === "created_at" ? "" : "created_at DESC,"} id DESC`).all().map(row => row.external_post_id);
        for (const pageSize of [30, 100]) {
          let fifth;
          for (let page = 1; page <= 5; page += 1) {
            const params = new URLSearchParams({ target, sort, page: String(page), page_size: String(pageSize) });
            const body = (await request(data, params)).body;
            assert.equal(body.pagination.page, page);
            assert.equal(body.pagination.quick_page_count, 5);
            assert.deepEqual(body.posts.map(row => row.external_post_id), expected.slice((page - 1) * pageSize, page * pageSize));
            if (page === 5) fifth = body;
          }
          const sixth = (await request(data, new URLSearchParams({ target, sort, page_size: String(pageSize), cursor: fifth.pagination.next_cursor }))).body;
          assert.equal(sixth.pagination.page, 6);
          assert.deepEqual(sixth.posts.map(row => row.external_post_id), expected.slice(pageSize * 5, pageSize * 6));
          const back = (await request(data, new URLSearchParams({ target, sort, page_size: String(pageSize), cursor: sixth.pagination.previous_cursor }))).body;
          assert.deepEqual(back.posts, fifth.posts);
          const response = await onRequestGet({ request: new Request(`https://example.com/api/archive?target=${target}&page=6&page_size=${pageSize}`), env: { DB: data.db } });
          assert.equal(response.status, 400);
        }
      }
    }
    for (const query of data.queries.filter(item => item.sql.includes("WITH candidates"))) assert.ok(query.rows <= 501);
  } finally { data.sqlite.close(); }
});

test("metadata is reused across pages and sorts, expires without extending response freshness, and bypasses after a mutation", async () => {
  const data = fixture(6000);
  const stored = new Map();
  const original = globalThis.caches;
  globalThis.caches = { default: {
    async match(request) { return stored.get(request.url)?.clone(); },
    async put(request, response) { stored.set(request.url, response.clone()); },
  } };
  try {
    const first = (await request(data, new URLSearchParams({ page: "1" }))).body;
    const before = data.queries.length;
    const second = (await request(data, new URLSearchParams({ page: "2", sort: "upvotes" }))).body;
    assert.deepEqual(second.sources, first.sources);
    assert.deepEqual(second.runs, first.runs);
    assert.deepEqual(second.topic_trends, first.topic_trends);
    assert.equal(data.queries.length - before, 2, "only current stats/visibility and posts need D1");
    const unknownTopic = await onRequestGet({
      request: new Request("https://example.com/api/archive?topic=999999"), env: { DB: data.db },
    });
    assert.equal(unknownTopic.status, 400, "cached metadata cannot bypass selected topic validation");
    assert.equal((await unknownTopic.json()).error, "Unknown topic filter.");
    const metadataKey = [...stored.keys()].find(key => new URL(key).pathname === "/api/archive-metadata");
    const metadata = await stored.get(metadataKey).clone().json();
    stored.set(metadataKey, new Response(JSON.stringify({ ...metadata, expires_at: Date.now() + 9000 })));
    const third = await request(data, new URLSearchParams({ page: "3" }));
    assert.match(third.response.headers.get("cache-control"), /s-maxage=[0-9]$/);
    stored.set(metadataKey, new Response(JSON.stringify({ ...metadata, expires_at: Date.now() - 1 })));
    const beforeExpired = data.queries.length;
    await request(data, new URLSearchParams({ page: "4" }));
    assert.ok(data.queries.length - beforeExpired > 2);
    const beforeBypass = data.queries.length;
    const bypass = await request(data, new URLSearchParams({ page: "5" }), { "x-tc-refresh": "1" });
    assert.equal(bypass.response.headers.get("cache-control"), "no-store");
    assert.ok(data.queries.length - beforeBypass > 2);
    data.sqlite.exec("UPDATE archives SET is_public=0 WHERE archive_key='dcinside-agent-stack'");
    const beforeVisibility = data.queries.length;
    await request(data, new URLSearchParams({ page: "2", sort: "comments" }));
    assert.ok(data.queries.length - beforeVisibility > 2, "changed public catalog invalidates metadata");
  } finally { globalThis.caches = original; data.sqlite.close(); }
});

test("list skips history and duplicate scans, runs stay public and separate from full responses", async () => {
  const data = fixture(1200);
  const original = globalThis.caches;
  const stored = new Map();
  globalThis.caches = { default: {
    async match(key) { return stored.get(key.url)?.clone(); },
    async put(key, value) { stored.set(key.url, value.clone()); },
  } };
  try {
    data.sqlite.exec(`
      INSERT INTO crawl_runs(source_key,run_type,status,started_at,error_message)
      VALUES ('fixture','hot','failed','2026-12-13','internal error detail');
    `);
    for (const target of ["all", "dcinside-singularity"]) {
      const params = "target=" + target;
      const before = data.queries.length;
      const list = (await request(data, params + "&view=list")).body;
      assert.equal(list.runs_deferred, true);
      assert.equal(list.runs, undefined);
      assert.equal(list.summary.recent_runs, null);
      const queries = data.queries.slice(before);
      assert.ok(queries.every(q => !q.sql.includes("crawl_runs")));
      const posts = queries.find(q => q.sql.includes("id AS cursor_id"));
      assert.equal(posts.rows, 31);
      assert.doesNotMatch(posts.sql, /MATERIALIZED/);
      const plan = data.sqlite.prepare("EXPLAIN QUERY PLAN " + posts.sql).all(...posts.values);
      assert.ok(plan.every(row => !/TEMP B-TREE|SCAN posts/.test(row.detail)));
      const historyStart = data.queries.length;
      const history = (await request(data, params + "&view=runs")).body;
      assert.ok(data.queries.slice(historyStart).every(q => !/FROM posts|archive_stats/.test(q.sql)));
      assert.equal(history.runs.length, 1);
      assert.equal(JSON.stringify(history).includes("internal error detail"), false);
      const full = (await request(data, params)).body;
      assert.deepEqual(history.runs, full.runs);
      assert.deepEqual(list.posts, full.posts);
      assert.deepEqual(list.pagination, full.pagination);
      for (const view of ["runs", "list"]) {
        const repeat = await request(data, params + "&view=" + view);
        assert.equal(repeat.response.headers.get("x-tc-cache"), "hit");
        assert.deepEqual(repeat.body, view === "runs" ? history : list);
      }
    }
    data.sqlite.exec("UPDATE posts SET status='hidden' WHERE id=1200");
    const fresh = await request(data, "view=list", { "x-tc-refresh": "1" });
    assert.equal(fresh.body.posts[0].post_id, 1199);
    assert.equal(fresh.response.headers.get("cache-control"), "no-store");
    // Simulate a later visit after both edge entries have expired.
    stored.clear();
    data.sqlite.exec(`
      INSERT INTO posts (id, source_key, archive_key, external_post_id, canonical_post_key,
        title, post_url, created_at, created_at_raw, fetched_at, first_seen_at, last_seen_at, qualifies_by)
      SELECT 1201, source_key, archive_key, '1201', '1201', 'new', post_url, '2026-12-13T00:00:00Z',
             created_at_raw, fetched_at, first_seen_at, last_seen_at, qualifies_by FROM posts WHERE id=1;
    `);
    const later = (await request(data, "view=list")).body;
    assert.equal(later.posts[0].post_id, 1201);
    assert.ok(later.posts.every(row => row.post_id !== 1200));
    const next = (await request(data, "view=list&cursor=" + later.pagination.next_cursor)).body;
    assert.deepEqual(next.posts, (await request(data, "view=list&page=2")).body.posts);
    data.sqlite.exec("UPDATE archives SET is_public=0 WHERE archive_key='dcinside-singularity'");
    assert.deepEqual((await request(data, "view=runs&target=all")).body.runs, []);
    const denied = await onRequestGet({ request: new Request("https://example.com/api/archive?view=runs"), env: { DB: data.db } });
    assert.equal(denied.status, 400);
  } finally { globalThis.caches = original; data.sqlite.close(); }
});

test("ranked cache checks live membership, catalog, mode, refresh and expiry before reuse", async () => {
  const data = fixture(240);
  const stored = new Map();
  const original = globalThis.caches;
  globalThis.caches = { default: {
    async match(key) { return stored.get(key.url)?.clone(); },
    async put(key, value) { stored.set(key.url, value.clone()); },
  } };
  const params = "target=all&page=6&jump=1";
  const counts = { ["a" + Buffer.from("dcinside-singularity").toString("hex").toUpperCase()]: 240 };
  const boundary = ["2026-09-05T00:00:00Z", 1];
  try {
    data.sqlite.prepare("UPDATE archive_rank_state SET mode='public', groups_json=?")
      .run(JSON.stringify({ g0: [...boundary, counts] }));
    data.sqlite.prepare("INSERT INTO archive_rank_groups(group_key,cells_json) VALUES('g0',?)")
      .run(JSON.stringify({ c0: [...boundary, 240, counts] }));
    data.sqlite.prepare("INSERT INTO archive_rank_boundaries VALUES(?,?,'g0','c0')").run(...boundary);
    const first = await request(data, params);
    const before = data.queries.length;
    const hit = await request(data, params);
    assert.deepEqual(hit.body, first.body);
    assert.equal(hit.response.headers.get("cache-control"), "no-store");
    assert.equal(hit.response.headers.get("x-tc-cache"), "rank-hit");
    assert.equal(data.queries.length - before, 2);
    assert.equal(first.body.posts[0].post_id, 90);
    for (const headers of [{ "x-tc-refresh": "1" }, { "cache-control": "no-store" }]) {
      assert.equal((await request(data, params, headers)).response.headers.get("x-tc-cache"), "bypass");
    }
    const key = [...stored.keys()].find(k => new URL(k).searchParams.get("format") === "ranked-v1");
    const meta = [...stored.keys()].find(k => new URL(k).pathname === "/api/archive-metadata");
    const value = await stored.get(meta).clone().json();
    const end = Date.now() + 7000;
    stored.set(meta, new Response(JSON.stringify({ ...value, expires_at: end })));
    stored.get(key).headers.set("x-tc-expires-at", String(Date.now() - 1));
    assert.equal((await request(data, params)).response.headers.get("x-tc-cache"), "rank-miss");
    assert.ok(Number(stored.get(key).headers.get("x-tc-expires-at")) <= end);
    assert.equal((await request(data, params + "&page_size=20")).body.posts[0].post_id, 140);
    assert.equal((await request(data, params + "&exclude_archive=game-news")).response.headers.get("x-tc-cache"), "rank-miss");
    const status = async (query, env = {}) => (await onRequestGet({
      request: new Request("https://example.com/api/archive?" + query), env: { DB: data.db, ...env },
    })).status;
    assert.equal(await status("target=all&page=6"), 400);
    assert.equal(await status(params, { ARCHIVE_RANK_JUMPS: "0" }), 409);
    data.sqlite.exec("UPDATE archive_rank_state SET mode='off'");
    assert.equal(await status(params), 409);
    data.sqlite.exec("UPDATE archive_rank_state SET mode='public'; UPDATE posts SET status='hidden' WHERE id=90");
    const hidden = await request(data, params);
    assert.equal(hidden.body.posts[0].post_id, 89);
    assert.equal(hidden.response.headers.get("x-tc-cache"), "rank-miss");
    data.sqlite.exec("UPDATE posts SET title='edited' WHERE id=89; UPDATE archive_stats SET stats_version=stats_version+1");
    assert.equal((await request(data, params)).body.posts[0].title, "edited");
    data.sqlite.exec("UPDATE archives SET is_public=0 WHERE archive_key='game-news'");
    const changed = await request(data, params);
    assert.equal(changed.response.headers.get("x-tc-cache"), "rank-miss");
    assert.ok(!changed.body.archives.some(a => a.archive_key === "game-news"));
    globalThis.caches.default = { match() { throw Error("offline"); }, put() { throw Error("offline"); } };
    assert.deepEqual((await request(data, params)).body, changed.body);
  } finally { globalThis.caches = original; data.sqlite.close(); }
});

test("last button shares only metadata and recomputes the end even across a page boundary", async () => {
  const data = fixture(241);
  const stored = new Map();
  const original = globalThis.caches;
  globalThis.caches = { default: {
    async match(key) { return stored.get(key.url)?.clone(); },
    async put(key, value) { stored.set(key.url, value.clone()); },
  } };
  try {
    const params = "target=all&page=" + Number.MAX_SAFE_INTEGER;
    const first = await request(data, params);
    assert.equal(first.body.pagination.page, 9);
    assert.equal(first.response.headers.get("cache-control"), "no-store");
    assert.equal(stored.size, 1);
    data.sqlite.exec("DELETE FROM posts WHERE id=1; UPDATE archive_stats SET active_post_count=240 WHERE archive_key='dcinside-singularity'");
    const before = data.queries.length;
    const last = await request(data, params);
    assert.equal(last.body.pagination.page, 8);
    assert.equal(last.body.posts.at(-1).post_id, 2);
    assert.equal(data.queries.length - before, 2);
    assert.equal(stored.size, 1);
  } finally { globalThis.caches = original; data.sqlite.close(); }
});

test("optional cache failures still return the bounded DB result", async () => {
  const data = fixture();
  const original = globalThis.caches;
  globalThis.caches = { default: {
    match() { throw new Error("synthetic cache failure"); },
    put() { throw new Error("synthetic cache failure"); },
  } };
  try {
    const { body } = await request(data, new URLSearchParams({ page: "5" }));
    assert.equal(body.posts.length, 30);
    assert.equal(body.pagination.page, 5);
  } finally { globalThis.caches = original; data.sqlite.close(); }
});

test("AI Korean and original titles share bounded search and subject/public visibility rules", async () => {
  const data = fixture(3);
  const clock = publicationClock(data.sqlite);
  clock.set("2026-11-09T01:00:00.000Z");
  try {
    const key = seedAiInclude(data.sqlite, { itemId: "ai-search-3", evaluatedAt: "2026-11-09T00:00:00Z" });
    data.sqlite.prepare("UPDATE posts SET canonical_post_key=? WHERE id=3").run(key);
    data.sqlite.exec(`INSERT OR IGNORE INTO archives(archive_key,display_name,content_kind) VALUES('ai-practice','AI 실전','article');
      INSERT OR IGNORE INTO archive_stats(archive_key) VALUES('ai-practice');
      UPDATE posts SET archive_key='ai-practice', title='프로젝트 운영 실패와 복구', original_title='Hermes operational recovery',
        summary='프로젝트 작업을 나누고 실패를 복구한 경험.', publisher='Hermes', subject='프로젝트 운영',
        content_kind='experience', evidence_level='full_text', created_at_basis='first_seen' WHERE id=3;
      UPDATE archive_stats SET active_post_count=1,subject_options_json='["프로젝트 운영"]' WHERE archive_key='ai-practice';
      UPDATE archive_stats SET active_post_count=2 WHERE archive_key='dcinside-singularity';`);
    for (const q of ['복구', 'Hermes']) {
      const { body } = await request(data, new URLSearchParams({target:'ai-practice',q,subject:'프로젝트 운영'}));
      assert.deepEqual(body.posts.map(row => row.post_id), [3]);
      assert.equal(body.posts[0].original_title, 'Hermes operational recovery');
      assert.equal(body.posts[0].summary, '프로젝트 작업을 나누고 실패를 복구한 경험.');
      assert.equal(body.posts[0].created_at_basis, 'first_seen');
      assert.equal(body.posts[0].content_kind, 'experience');
      assert.equal(body.posts[0].first_published_at, '2026-11-09T01:00:00.000Z');
    }
    assert.equal((await request(data, 'target=ai-practice&q=Hermes&subject=생활+비서')).body.posts.length, 0);
    assert.equal((await request(data, 'target=all&q=Hermes')).body.posts.length, 1);
    data.sqlite.exec("UPDATE archives SET is_public=0 WHERE archive_key='ai-practice'");
    assert.equal((await request(data, 'target=all&q=Hermes')).body.posts.length, 0);
    assert.ok(data.queries.filter(q => q.sql.includes('WITH candidates')).every(q => q.rows <= 512));
  } finally { data.sqlite.close(); clock.close(); }
});

function aiFixture(count = 1200) {
  const data = fixture(0);
  const clock = publicationClock(data.sqlite);
  const insert = data.sqlite.prepare(`INSERT INTO posts (
    id,source_key,archive_key,external_post_id,canonical_post_key,title,post_url,created_at,
    created_at_raw,created_at_basis,fetched_at,first_seen_at,last_seen_at,qualifies_by,subject,upvotes,comments)
    VALUES (?,'ai-practice-hermes','ai-practice',?,?,?,'https://example.com','2026-09-05T00:00:00Z',
      '2026-09-05T00:00:00Z','source','2026-09-05T00:00:00Z','2026-09-05T00:00:00Z',
      '2026-09-05T00:00:00Z','fixture','프로젝트 운영',?,?)`);
  data.sqlite.exec("BEGIN");
  for (let id = 1; id <= count; id++) {
    const timestamp = new Date(Date.UTC(2026, 10, 1) + ((id * 13) % 23) * 3600_000).toISOString();
    clock.set(timestamp);
    const key = seedAiInclude(data.sqlite, { itemId: `ai-fixture-${id}`, evaluatedAt: "2026-10-31T00:00:00Z" });
    insert.run(id, String(id), key, id % 97 === 0 ? "needle" : "post", id % 7, id % 5);
    assert.equal(data.sqlite.prepare("SELECT first_published_at FROM posts WHERE id=?").get(id).first_published_at, timestamp);
  }
  data.sqlite.prepare("UPDATE archive_stats SET active_post_count=? WHERE archive_key='ai-practice'").run(count);
  data.sqlite.exec("UPDATE archive_stats SET active_post_count=0 WHERE archive_key='dcinside-singularity'; COMMIT");
  return { ...data, clock };
}

test("AI first-publication SQL traverses tied dates both ways with the scoped index and original dates intact", async () => {
  const data = aiFixture();
  try {
    const expected = data.sqlite.prepare("SELECT id FROM posts WHERE title='post' ORDER BY first_published_at DESC,id DESC").all().map(row => row.id);
    const params = new URLSearchParams({ target: "ai-practice", q: "post", page_size: "30" });
    let page = (await request(data, params)).body;
    const collected = [];
    for (let step = 0; step < 60; step++) {
      collected.push(...page.posts.map(row => row.post_id));
      assert.ok(page.posts.every(row => row.first_published_at && row.created_at === "2026-09-05T00:00:00Z"));
      if (!page.pagination.has_next) break;
      const prior = page;
      const next = JSON.parse(Buffer.from(page.pagination.next_cursor, "base64url"));
      assert.equal(next.sort, "first_published_at");
      assert.equal(next.key.length, 2);
      assert.equal(JSON.parse(next.signature).ordering, "ai-first-published-v1");
      params.set("cursor", page.pagination.next_cursor);
      page = (await request(data, params)).body;
      const back = new URLSearchParams(params);
      back.set("cursor", page.pagination.previous_cursor);
      assert.deepEqual((await request(data, back)).body.posts, prior.posts);
    }
    assert.deepEqual(collected, expected);
    assert.equal(new Set(collected).size, collected.length);
    for (const query of data.queries.filter(row => row.sql.includes("id AS cursor_id"))) {
      const plan = data.sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.values).map(row => row.detail).join("\n");
      assert.match(plan, /USING INDEX idx_posts_ai_first_published/, plan);
      // The ordered capped candidates can stream into the match projection.
      // The underlying posts lookup must seek the dedicated index.
      assert.doesNotMatch(query.sql, /AS MATERIALIZED/u);
      assert.match(plan, /SEARCH posts USING INDEX idx_posts_ai_first_published/, plan);
      assert.doesNotMatch(plan, /USE TEMP B-TREE|USING INDEX idx_posts_order_created_at/, plan);
      assert.ok(query.rows <= 512);
    }
  } finally { data.sqlite.close(); data.clock.close(); }
});

test("AI numbered and large last-page navigation use first-publication dates instead of source dates", async () => {
  for (const count of [95, 1200]) {
    const data = aiFixture(count);
    try {
      const expected = data.sqlite.prepare("SELECT id FROM posts ORDER BY first_published_at DESC,id DESC").all().map(row => row.id);
      const first = (await request(data, "target=ai-practice")).body;
      assert.deepEqual(first.posts.map(row => row.post_id), expected.slice(0, 30));
      const last = (await request(data, "target=ai-practice&page=9999")).body;
      const lastOffset = (Math.ceil(count / 30) - 1) * 30;
      assert.deepEqual(last.posts.map(row => row.post_id), expected.slice(lastOffset));
      assert.equal(last.pagination.has_next, false);
      if (count > 150) {
        const fifth = (await request(data, "target=ai-practice&page=5")).body;
        assert.deepEqual(fifth.posts.map(row => row.post_id), expected.slice(120, 150));
        const sixth = (await request(data, new URLSearchParams({ target: "ai-practice", cursor: fifth.pagination.next_cursor }))).body;
        assert.deepEqual(sixth.posts.map(row => row.post_id), expected.slice(150, 180));
        const back = (await request(data, new URLSearchParams({ target: "ai-practice", cursor: sixth.pagination.previous_cursor }))).body;
        assert.deepEqual(back.posts, fifth.posts);
      }
      for (const query of data.queries.filter(row => row.sql.includes("id AS cursor_id"))) {
        const plan = data.sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.values).map(row => row.detail).join("\n");
        assert.match(plan, /USING INDEX idx_posts_ai_first_published/, plan);
      }
    } finally { data.sqlite.close(); data.clock.close(); }
  }
});

test("AI empty filtered windows and exhausted cursor boundaries remain reversible", async () => {
  const data = aiFixture();
  try {
    const lastId = data.sqlite.prepare("SELECT id FROM posts ORDER BY first_published_at,id LIMIT 1").get().id;
    data.sqlite.prepare("UPDATE posts SET title=CASE WHEN id=? THEN 'rare' ELSE 'other' END").run(lastId);
    const params = new URLSearchParams({ target: "ai-practice", q: "rare" });
    let page = (await request(data, params)).body;
    assert.equal(page.posts.length, 0);
    assert.equal(page.pagination.has_next, true);
    const found = [];
    for (let step = 0; step < 5; step++) {
      found.push(...page.posts.map(row => row.post_id));
      if (!page.pagination.has_next) break;
      params.set("cursor", page.pagination.next_cursor);
      page = (await request(data, params)).body;
    }
    assert.deepEqual(found, [lastId]);
    const first = (await request(data, "target=ai-practice")).body;
    data.sqlite.exec("UPDATE posts SET status='hidden'");
    const empty = (await request(data, new URLSearchParams({ target: "ai-practice", cursor: first.pagination.next_cursor }))).body;
    assert.equal(empty.posts.length, 0);
    assert.equal(empty.pagination.has_previous, true);
    const boundary = JSON.parse(Buffer.from(empty.pagination.previous_cursor, "base64url"));
    assert.equal(boundary.key.length, 2);
    assert.match(boundary.key[0], /^2026-11-01T/);
    data.sqlite.exec("UPDATE posts SET status='active'");
    const previous = (await request(data, new URLSearchParams({ target: "ai-practice", cursor: empty.pagination.previous_cursor }))).body;
    assert.deepEqual(previous.posts, first.posts);
  } finally { data.sqlite.close(); data.clock.close(); }
});

test("AI ordering separates old cursors and edge cache while other archives reject the AI-only mode", async () => {
  const data = aiFixture(95);
  const original = globalThis.caches;
  const keys = [];
  globalThis.caches = { default: { async match(key) { keys.push(key.url); }, async put() {} } };
  try {
    const first = (await request(data, "target=ai-practice&q=post")).body;
    const decoded = JSON.parse(Buffer.from(first.pagination.next_cursor, "base64url"));
    const signature = JSON.parse(decoded.signature);
    delete signature.ordering;
    decoded.signature = JSON.stringify(signature);
    const stale = Buffer.from(JSON.stringify(decoded)).toString("base64url");
    const response = await onRequestGet({ request: new Request(`https://example.com/api/archive?target=ai-practice&q=post&cursor=${stale}`), env: { DB: data.db } });
    assert.equal(response.status, 400);
    for (const target of ["game-news", "dcinside-singularity", "all", "favorites"]) {
      const rejected = await onRequestGet({ request: new Request(`https://example.com/api/archive?target=${target}&sort=first_published_at`), env: { DB: data.db } });
      assert.equal(rejected.status, 400);
    }
    const responseKey = keys.find(key => new URL(key).pathname === "/api/archive");
    assert.equal(new URL(responseKey).searchParams.get("ordering"), "ai-first-published-v1");
    assert.equal(new URL(responseKey).searchParams.get("sort"), "first_published_at");
    await request(data, "target=game-news");
    const gameKey = keys.find(key => new URL(key).pathname === "/api/archive" && new URL(key).searchParams.get("target") === "game-news");
    assert.equal(new URL(gameKey).searchParams.has("ordering"), false);
    assert.equal(new URL(gameKey).searchParams.get("sort"), "created_at");
  } finally { globalThis.caches = original; data.sqlite.close(); data.clock.close(); }
});

test("topic filter joins current ordered slots and legacy assignments by post ID only", async t => {
  const data = fixture(655);
  t.after(() => data.sqlite.close());
  data.sqlite.exec(`PRAGMA foreign_keys=ON;
    INSERT INTO community_topics(id,archive_key,normalized_label,label,first_seen_at,last_seen_at) VALUES
      (1,'dcinside-singularity','one','One','now','now'),(2,'dcinside-singularity','two','Two','now','now'),
      (3,'dcinside-singularity','three','Three','now','now'),(4,'dcinside-agent-stack','four','Four','now','now');
    INSERT INTO community_post_topics VALUES(651,2,1,'before');
    INSERT INTO community_post_topic_analyses
      (post_id,archive_key,input_hash,instruction_version,model_id,analyzed_at,topic_1,topic_2,topic_3)
      SELECT id,archive_key,lower(hex(zeroblob(32))),'v1','m','after',
        CASE WHEN id=652 THEN 2 ELSE 1 END, CASE WHEN id=653 THEN 2 END,
        CASE WHEN id>=654 THEN 2 END FROM posts WHERE id>651;
    UPDATE posts SET status='hidden' WHERE id=655;
    UPDATE posts SET upvotes=10 WHERE id>=651;`);
  const upgrade = await readFile(new URL("../cloudflare/migrations/041_topic_results.sql", import.meta.url), "utf8");
  data.sqlite.exec(upgrade);
  data.sqlite.exec(upgrade);
  data.sqlite.exec(`
    INSERT INTO community_topic_profiles VALUES(10,'dcinside-singularity','v2','m');
    INSERT INTO community_topic_profiles VALUES(20,'dcinside-agent-stack','v2','m');
    INSERT INTO community_topic_results VALUES(650,10,zeroblob(32),1756684800,2,NULL,NULL);
    INSERT INTO community_topic_results VALUES(649,10,zeroblob(32),1756684800,1,2,NULL);
    INSERT INTO community_topic_results VALUES(648,10,zeroblob(32),1756684800,1,3,2);
    INSERT INTO community_topic_results VALUES(647,10,zeroblob(32),1756684800,2,NULL,NULL);
    UPDATE posts SET status='hidden' WHERE id=647;
    UPDATE posts SET upvotes=10 WHERE id BETWEEN 648 AND 650;`);
  assert.equal(data.sqlite.prepare("SELECT assigned_at FROM community_topic_assignments WHERE post_id=650")
    .get().assigned_at, "2025-09-01T00:00:00Z");
  for (const values of ["651,20,zeroblob(32),1,1,NULL,NULL", "652,10,zeroblob(32),1,1,NULL,NULL",
    "646,10,zeroblob(31),1,1,NULL,NULL", "646,10,zeroblob(32),1,1,NULL,1"]) {
    assert.throws(() => data.sqlite.exec("INSERT INTO community_topic_results VALUES(" + values + ")"));
  }
  assert.throws(() => data.sqlite.exec("UPDATE community_topic_profiles SET model_id='changed'"));
  assert.throws(() => data.sqlite.exec(
    "INSERT OR REPLACE INTO community_topic_profiles VALUES(10,'dcinside-singularity','new','m')"));
  for (const sort of ["upvotes", "created_at", "comments"]) {
    const { body } = await request(data, `topic=2&sort=${sort}`);
    const ids = body.posts.map(p => p.post_id);
    // ID 650 has zero comments and intentionally falls in the second scan.
    if (sort === "comments") {
      assert.ok(!ids.includes(650));
      const params = new URLSearchParams({ topic: "2", sort, cursor: body.pagination.next_cursor });
      ids.push(...(await request(data, params.toString())).body.posts.map(p => p.post_id));
    }
    assert.deepEqual(ids.sort(), [648,649,650,651,652,653,654]);
    const stmt = data.queries.findLast(q => q.sql.includes("WITH candidates"));
    const plan = data.sqlite.prepare(`EXPLAIN QUERY PLAN ${stmt.sql}`).all(...stmt.values);
    assert.ok(plan.some(r => /SEARCH analysis USING INTEGER PRIMARY KEY/i.test(r.detail)));
    assert.ok(plan.some(r => /SEARCH classified USING INTEGER PRIMARY KEY/i.test(r.detail)));
    assert.ok(plan.some(r => /SEARCH selected_post_topic USING/i.test(r.detail)));
    assert.ok(plan.every(r => !/SCAN (analysis|selected_post_topic|classified|profile)/i.test(r.detail)));
  }
  assert.throws(() => data.sqlite.exec("UPDATE community_post_topic_analyses SET topic_3=topic_1 WHERE post_id=652"));
  assert.throws(() => data.sqlite.exec("UPDATE community_post_topic_analyses SET topic_3=98 WHERE post_id=652"));
  const invalid = await onRequestGet({ request: new Request("https://example.com/api/archive?topic=4"), env: { DB: data.db } });
  assert.equal(invalid.status, 400);
  data.sqlite.exec("DELETE FROM community_topics WHERE id=2");
  assert.equal(data.sqlite.prepare("SELECT count(*) n FROM community_topic_assignments WHERE topic_id=2").get().n, 0);
  assert.equal(data.sqlite.prepare("SELECT count(*) n FROM community_post_topic_analyses").get().n, 4);
});

test("retiring insertion order preserves every post and can be repeated or reversed", async t => {
  const data = fixture(521);
  const { sqlite } = data;
  t.after(() => sqlite.close());
  const [build, retire] = await Promise.all(["033_archive_arrivals", "039_retire_archive_arrivals"].map(
    name => readFile(new URL(`../cloudflare/migrations/${name}.sql`, import.meta.url), "utf8")
  ));
  const posts = () => sqlite.prepare("SELECT * FROM posts ORDER BY id").all();
  const buckets = () => sqlite.prepare("SELECT * FROM archive_arrival_groups ORDER BY archive_key, bucket").all();
  const objects = () => sqlite.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'archive_arrival*'").all();
  assert.deepEqual(objects(), []);
  sqlite.exec("UPDATE posts SET status='hidden' WHERE id=260");
  const before = posts();
  sqlite.exec(build);
  const index = buckets();
  assert.equal(index.length, 3);
  assert.equal(objects().length, 4);
  sqlite.exec(retire);
  sqlite.exec(retire);
  assert.deepEqual(objects(), []);
  assert.deepEqual(posts(), before);
  const { body } = await request(data, "sort=created_at");
  assert.equal(body.posts.length, 30);
  assert.equal("arrival_heads" in body.summary, false);
  assert.ok(data.queries.every(query => !query.sql.includes("archive_arrival")));
  sqlite.exec(build);
  assert.deepEqual(buckets(), index);
  assert.deepEqual(posts(), before);
});

test("a concurrent newest-cell split keeps old anchors valid and returns the exact numbered page", async () => {
  const data = fixture(750);
  const { sqlite } = data;
  const statements = (await readFile(new URL("../cloudflare/archive_rank_repack.sql", import.meta.url), "utf8"))
    .split(/^-- next statement\s*$/m).map(sql => sql.replace(/^--[^\r\n]*(?:\r?\n|$)/gm, "").trim());
  function repack() {
    const { group_key } = sqlite.prepare("SELECT group_key FROM archive_rank_groups WHERE needs_work=1").get();
    sqlite.exec("BEGIN");
    for (const sql of statements) {
      const stmt = sqlite.prepare(sql);
      if (sql.includes("?1")) stmt.all({ "?1": group_key });
      else stmt.all();
    }
    sqlite.exec("COMMIT");
    return group_key;
  }
  try {
    const counts = { ["a" + Buffer.from("dcinside-singularity").toString("hex").toUpperCase()]: 750 };
    const edge = ["", -9007199254740991];
    sqlite.prepare("UPDATE archive_rank_state SET mode='public',groups_json=?")
      .run(JSON.stringify({ g0: [...edge, counts] }));
    sqlite.prepare("INSERT INTO archive_rank_groups(group_key,cells_json,needs_work) VALUES('g0',?,1)")
      .run(JSON.stringify({ c0: [...edge, 750, counts] }));
    sqlite.prepare("INSERT INTO archive_rank_boundaries VALUES(?,?,'g0','c0')").run(...edge);
    repack();
    sqlite.exec(`INSERT INTO posts(id,source_key,archive_key,external_post_id,canonical_post_key,title,post_url,
          created_at,created_at_raw,fetched_at,first_seen_at,last_seen_at,qualifies_by)
      SELECT id+750,source_key,archive_key,id+750,id+750,title,post_url,created_at,created_at_raw,
             fetched_at,first_seen_at,last_seen_at,qualifies_by FROM posts WHERE id<=25;
      UPDATE archive_stats SET active_post_count=775,stats_version=stats_version+1 WHERE archive_key='dcinside-singularity';`);
    const send = data.db.batch;
    let split = false;
    data.db.batch = async items => {
      if (!split && data.queries.at(-1)?.sql.includes("SELECT cells_json FROM archive_rank_groups")) {
        const key = repack();
        assert.equal(sqlite.prepare("SELECT needs_work FROM archive_rank_groups WHERE group_key=?").get(key).needs_work, 0);
        split = true;
      }
      return send(items);
    };
    for (const page of [6, 13, 22]) {
      const { body } = await request(data, "target=all&page=" + page + "&jump=1&page_size=30");
      const expected = sqlite.prepare("SELECT id FROM posts WHERE status='active' ORDER BY created_at DESC,id DESC LIMIT 30 OFFSET ?")
        .all((page - 1) * 30).map(row => row.id);
      assert.deepEqual(body.posts.map(post => post.post_id), expected);
      assert.ok(split);
    }
  } finally { sqlite.close(); }
});
