import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const read = path => readFile(new URL("../" + path, import.meta.url), "utf8");
const dataUrl = source => "data:text/javascript;base64," + Buffer.from(source).toString("base64");
const authUrl = dataUrl(await read("functions/api/_auth.js"));
const auth = await import(authUrl);
const { onRequest } = await import(dataUrl((await read("functions/api/operations.js")).replace("./_auth.js", authUrl)));
const schema = await read("cloudflare/schema.sql");
const env = { TC_AUTH_SESSION_SECRET: auth.encodeBase64Url(new Uint8Array(32).fill(9)) };
const admin = "__Host-tc_admin=" + await auth.createSessionToken(env, auth.AUTH_STATE_ADMIN);
const link = "__Host-tc_authenticated=" + await auth.createSessionToken(env, auth.AUTH_STATE_AUTHENTICATED, 1);

function database(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(schema);
  sqlite.exec(`INSERT INTO auth_secret_links(label,token_hash,created_at) VALUES('private','${"b".repeat(64)}','2026-01-01');
    INSERT OR IGNORE INTO sources(source_key,site_name,board_name,board_url)
       VALUES('dcinside-singularity','dc','특갤','example.test');
    INSERT INTO coverage_intervals VALUES('dcinside-singularity',1,20,'','2026-11-02T01:00:00Z','','','');
    INSERT INTO dc_curation_queue VALUES('dcinside-singularity','20','title','PRIVATE','2026-11-02',0);
    INSERT INTO dc_pending_titles VALUES('dcinside-singularity',0,'{"21":["2026-11-02",{"title":"PRIVATE"}]}');
    INSERT INTO dc_curation_queue VALUES('dcinside-singularity','17','excluded','PRIVATE','2026-10-25',0);
    INSERT INTO operations_lanes VALUES ('dc','2026-12-07T02:00:00Z',
     '{"dcinside-singularity":{"status":"failure","error":"PRIVATE","at":"2026-12-07T02:00:00Z","success_at":"2026-12-07T01:00:00Z"}}');`);
  const db = { sqlite, reads: [], prepare(sql) {
    return { sql, values: [], bind(...values) { this.values = values; return this; },
      async all() {
        db.reads.push(sql);
        return { results: sqlite.prepare(sql).all(...this.values), meta: { size_after: 320000000 } };
      } };
  }, async batch(statements) { return Promise.all(statements.map(s => s.all())); } };
  return db;
}

function get(DB, cookie = admin, method = "GET") {
  const request = new Request("https://todaycommunity.example/api/operations", { method, headers: { Cookie: cookie } });
  return onRequest({ request, env: { ...env, DB } });
}

test("operations rejects guest, credential-link, stale admin and writes before reading metrics", async t => {
  const db = database(t);
  const expired = "__Host-tc_admin=" + await auth.createSessionToken(env, auth.AUTH_STATE_ADMIN, null, Date.now() - 7 * 86400000);
  for (const cookie of ["", link, expired, admin + "bad"]) {
    const response = await get(db, cookie);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert.equal(response.headers.get("Vary"), "Cookie");
    assert.equal(response.headers.get("X-Robots-Tag"), "noindex, nofollow");
    assert.doesNotMatch(await response.text(), /PRIVATE|rows_read/u);
  }
  assert.equal((await get(db, admin, "POST")).status, 405);
  assert.equal((await get(db, admin, "OPTIONS")).status, 405);
  assert.ok(db.reads.every(sql => sql.includes("auth_secret_links")));
});

test("admin snapshot reads bounded active ranges, separates UTC usage and preserves unsuccessful coverage", async t => {
  const db = database(t);
  const now = Date.now();
  const stamp = new Date(now).toISOString();
  const day = stamp.slice(0, 10);
  const hour = Math.floor(now / 3600000);
  db.sqlite.prepare("INSERT INTO operations_hourly VALUES (?,?,?,?,?,?,?)").run(hour % 192, hour, 320000000, 77, 20, 2, stamp);
  db.sqlite.prepare("INSERT INTO operations_hourly VALUES (?,?,?,?,?,?,?)").run((hour - 24) % 192, hour - 24, 318000000, 87, 90, 1, new Date(now - 86400000).toISOString());
  db.sqlite.prepare("INSERT INTO operations_account VALUES(0,?,?,?,?)").run(day, 233, 106, stamp);
  const q = db.sqlite.prepare(`INSERT INTO ai_practice_queue
    (item_id,source_key,canonical_url,descriptor_json,discovered_at,updated_at)
    VALUES(?,'ai-practice-hermes',?,'{}',?,?)`);
  for (let i = 0; i < 90; i++) q.run("id" + i, "private" + i, stamp, stamp);
  db.sqlite.exec(`INSERT INTO ai_practice_discovery_manifests VALUES
     ('legacy','ai-practice-hermes','recent','PRIVATE',38,1,'pending','','',NULL,''),
     ('live:abc','ai-practice-hermes','recent','PRIVATE',14,2,'pending','','',NULL,'');`);
  const response = await get(db);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  const body = await response.json();
  assert.deepEqual(body.usage, { rows_read: 77, rows_written: 20, runs: 2 });
  assert.equal(body.usage_days.length, 8);
  assert.equal(body.usage_days[0].hours, 1);
  assert.equal(body.usage_days[0].attributed, false);
  assert.equal(body.usage_days[1].rows_read, 87);
  assert.equal(body.usage_days[2].hours, 0);
  assert.equal(body.account[0].rows_read, 233);
  assert.equal(body.size_bytes, 320000000);
  assert.ok(Math.abs(body.trend.bytes_per_day - 2000000) < 1000);
  assert.equal(body.lanes[0].events[0].status, "failure");
  assert.ok(body.lanes[0].events[0].success_at.startsWith("2026-12-07T01:00:00"));
  assert.equal(body.dc[0].title, 2);
  assert.equal(body.dc[0].covered_at, "2026-11-02T01:00:00Z");
  assert.equal(body.ai.find(row => row.source_key === "ai-practice-hermes").recent, 51);
  assert.equal(body.registration.entries, 12);
  assert.doesNotMatch(JSON.stringify(body), /PRIVATE|token_hash|canonical_url|secret_url|descriptor_json/u);
  assert.ok(db.reads.every(sql => !/\bcrawl_runs\b/iu.test(sql)));
  const [queueProbe] = db.reads.filter(sql => sql.includes("recent_buckets"));
  const steps = db.sqlite.prepare("EXPLAIN QUERY PLAN " + queueProbe).all().map(r => r.detail);
  assert.equal(steps.filter(step => step.includes("idx_ai_queue_pick")).length, 3);
  assert.equal(steps.filter(step => /^SEARCH [pc] USING .*INDEX .*\b(?:archive_key|item_id)=/u.test(step)).length, 4);
  assert.ok(steps.every(step => !/^SCAN [pcq]\b/u.test(step)));
});

test("old attempts wait for listing while fresh attempts, scheduled retries and comment continuations stay distinct", async t => {
  const db = database(t);
  const insert = db.sqlite.prepare(`INSERT INTO ai_practice_queue
    (item_id,source_key,canonical_url,descriptor_json,work_kind,status,last_attempt_at,next_attempt_at,discovered_at,updated_at)
    VALUES(?,'ai-practice-hermes',?,?,?,?,'2026-01-01',?,?,?)`);
  const now = new Date().toISOString();
  const old = "2022-01-01T00:00:00Z";
  const add = (id, kind, status, discovered, next = null, data = "{}") =>
    insert.run(id, "PRIVATE" + id, data, kind, status, next, discovered, now);
  add("fresh", "recent", "retry", now);
  add("held", "recent", "blocked", old);
  add("old", "backfill", "oversized", old);
  add("comments", "backfill", "retry", old, old, '{"metadata":{"followup_cursor":{}}}');
  add("pending", "backfill", "pending", old);
  add("interrupted", "recent", "pending", old);
  db.sqlite.prepare("UPDATE ai_practice_queue SET last_attempt_at=? WHERE item_id='interrupted'").run(now);
  add("stale-interruption", "recent", "pending", old);
  db.sqlite.prepare("UPDATE ai_practice_queue SET last_attempt_at=? WHERE item_id='stale-interruption'").run(old);
  add("overflow", "recent", "pending", old);
  db.sqlite.exec("UPDATE ai_practice_queue SET last_error='Waiting for the next model batch' WHERE item_id='overflow'");
  add("later", "recent", "retry", now, "2099-01-01T00:00:00Z");
  add("review", "recent", "review", now);
  add("processed", "recent", "processed", now);
  add("published", "recent", "retry", now, null, '{"metadata":{"followup_cursor":{}}}');
  db.sqlite.exec("UPDATE ai_practice_queue SET last_attempt_at='2026-01-02' WHERE item_id='published'");
  db.sqlite.exec(`INSERT INTO posts(source_key,archive_key,canonical_post_key,external_post_id,post_url,
    subject,title,created_at,created_at_raw,fetched_at,first_seen_at,last_seen_at,qualifies_by,status)
    VALUES('ai-practice-hermes','ai-practice','ai-practice:published','published','PRIVATE','',
      'PRIVATE','2026-01-01T00:00:00Z','','2026-01-01','2026-01-01','2026-01-01','ai','hidden');`);
  db.sqlite.prepare("INSERT INTO operations_lanes VALUES('ai',?,?)").run(now,
    JSON.stringify({ history: { status: "success", at: now, reports: 2, token: "PRIVATE" } }));
  const data = await (await get(db)).json();
  const find = body => body.ai.find(row => row.source_key === "ai-practice-hermes");
  const row = find(data);
  assert.deepEqual([row.retry_ready, row.retry_waiting, row.retry_held, row.retry_truncated], [3, 1, 5, false]);
  assert.equal(data.lanes.find(lane => lane.lane === "ai").events[0].reports, 2);
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE|_buckets|followup_cursor/);
  for (let i = 0; i < 90; i++) add("many" + i, "recent", "retry", now);
  const sampled = find(await (await get(db)).json());
  assert.equal(sampled.retry_truncated, true);
  // The first 50 recent entries include one protected post. It must
  // consume a sample slot without counting as pending work.
  assert.equal(sampled.retry_ready + sampled.retry_waiting + sampled.retry_held, 52);
});

test("DC queue separates waiting times from runnable stages, grouped titles and bad clocks", async t => {
  const db = database(t);
  const past = new Date(Date.now() - 3600000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const future = new Date(Date.now() + 7200000).toISOString().replace(/\.\d{3}Z$/, "Z");
  db.sqlite.exec(`DELETE FROM dc_curation_queue WHERE stage='title';
    UPDATE dc_pending_titles SET entries='{"21":["${past}",{"title":"PRIVATE"}],"28":["${future}",{}],"29":"PRIVATE"}';
    INSERT INTO dc_curation_queue VALUES
      ('dcinside-singularity','19','approved',NULL,'2001-01-01',0),
      ('dcinside-singularity','20','title','PRIVATE','${past}',0),
      ('dcinside-singularity','22','body','PRIVATE','${future}',1),
      ('dcinside-singularity','23','selected','PRIVATE','${past}',1),
      ('dcinside-singularity','24','approved','PRIVATE','unknown',0);`);
  const body = await (await get(db)).json();
  assert.equal(body.dc[0].title, 4);
  assert.equal(body.dc[0].approved, 1);
  assert.deepEqual(body.dc[0].queue, {
    ready: 3, delayed: 2, unknown: 2, sampled: false,
    oldest_at: new Date(past).toISOString(), next_at: new Date(future).toISOString(),
  });
  assert.doesNotMatch(JSON.stringify(body), /PRIVATE|payload|available_at/u);
});

test("DC queue bounds time samples per source and stage at 501", async t => {
  const db = database(t);
  db.sqlite.exec(`INSERT OR IGNORE INTO sources(source_key,site_name,board_name,board_url)
    VALUES('dcinside-ai-utilize','dc','에활갤','example.test');
    WITH RECURSIVE counter(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM counter WHERE n<504)
    INSERT INTO dc_curation_queue SELECT 'dcinside-ai-utilize',n,'selected','PRIVATE','2099-01-01',0 FROM counter;`);
  const { dc } = await (await get(db)).json();
  assert.equal(dc[0].queue.sampled, false);
  assert.equal(dc[1].selected, 501);
  assert.deepEqual(dc[1].queue, {
    ready: 0, delayed: 501, unknown: 0, sampled: true,
    oldest_at: null, next_at: "2099-01-01T00:00:00.000Z",
  });
});

test("game article metrics expose only bounded, source-specific counts and a separate listing timestamp", async t => {
  const db = database(t);
  const now = new Date().toISOString();
  const sample = { direct: 2, no_evidence: 1, failed: 2, decisions: 3, included: 1, listing: "success" };
  async function readSite(extra, name = "thisisgame") {
    const state = { [name]: { at: now, status: "partial", listing_success_at: now,
      intake: { ...sample, url: "PRIVATE", ...extra } } };
    db.sqlite.prepare("INSERT OR REPLACE INTO operations_lanes VALUES('game',?,?)")
      .run(now, JSON.stringify(state));
    const body = await (await get(db)).json();
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE/u);
    return body.lanes.find(r => r.lane === "game").events[0].intake;
  }
  assert.deepEqual(await readSite({}), { ...sample, listing_success_at: now });
  assert.equal(await readSite({}, "topics"), undefined);
  for (const invalid of [{ direct: 16 }, { listing: "PRIVATE" }, { failed: true }, { included: 4 },
    { no_evidence: -1 }, { decisions: 41 }, { failed: 97 }]) {
    assert.equal(await readSite(invalid), undefined);
  }
});

test("DC curation only returns plausible numeric counts for the last pipeline", async t => {
  const db = database(t);
  const at = new Date().toISOString();
  const sample = { titles: 255, selected: 9, body_requests: 26, approved: 20, excluded: 2, skipped: 2,
    review: 1, unavailable: 0, deferred: 1, published: 24, paused_galleries: 1, image_demand: 22,
    image_requests_budget_used: 22, images_seen: 22, image_no_budget: 0, image_partial_budget: 0,
    image_only_no_budget: 0, review_incomplete_images: 1 };
  async function readLast(overrides) {
    const pipeline = { status: "partial", at, intake: { ...sample, raw: "PRIVATE", ...overrides } };
    db.sqlite.prepare("INSERT OR REPLACE INTO operations_lanes VALUES('curation',?,?)")
      .run(at, JSON.stringify({ pipeline }));
    const data = await (await get(db)).json();
    assert.doesNotMatch(JSON.stringify(data), /PRIVATE/);
    return data.lanes.find(row => row.lane === "curation").events[0];
  }
  assert.deepEqual((await readLast({})).intake, sample);
  const large = { titles: 900, selected: 77, body_requests: 43 };
  assert.deepEqual((await readLast(large)).intake, { ...sample, ...large });
  for (const bad of [{ selected: 256 }, { body_requests: 25 }, { images_seen: 23 }, { review: 3 },
    { review_incomplete_images: 2 }, { image_only_no_budget: 1 }, { paused_galleries: "1" }]) {
    assert.equal((await readLast(bad)).intake, undefined);
  }
});

test("daily breakdowns use the original batch, separate topic bills and reject unknown or stale counters", async t => {
  const db = database(t);
  const now = Date.now(), hour = Math.floor(now / 3600000), day = Math.floor(hour / 24);
  const stamp = new Date(now).toISOString();
  const today = stamp.slice(0, 10);
  const slot = `d${day % 8}`;
  const addHour = db.sqlite.prepare("INSERT INTO operations_hourly VALUES (?,?,?,?,?,?,?)");
  addHour.run(hour % 192, hour, 5, 115, 8, 4, stamp);
  // The 192-hour ring may also retain a fraction of the previous (ninth) date.
  if (hour % 24 < 23) {
    addHour.run((hour - 191) % 192, hour - 191, 5, 991, 779, 4, new Date(now - 191 * 3600000).toISOString());
  }
  const addLane = (lane, usage) => db.sqlite.prepare("INSERT INTO operations_lanes VALUES(?,?,?)")
    .run(lane, stamp, JSON.stringify({ _usage: { ...usage, status: "success" } }));
  addLane("game", { topics: { [slot]: [today, 105, 2, 3] }, game: { [slot]: [today, 10, 6, 1] },
    private: { [slot]: [today, 1, 1, 1] } });
  addLane("ai", { ai: { [slot]: [today, "PRIVATE", 1, 2] } });
  addLane("fm", { fm: { [slot]: ["2000-01-01", 5, 2, 1] } });
  addLane("curation", { curation: { [slot]: [today, 0, -1, 1] } });
  const report = await (await get(db)).json();
  assert.equal(db.reads.length, 8);
  assert.deepEqual(report.usage_days[0], {
    utc_day: today, hours: 1, rows_read: 115, rows_written: 8, runs: 4, attributed: true, jobs: [
      { job: "game", rows_read: 10, rows_written: 6, runs: 1 },
      { job: "topics", rows_read: 105, rows_written: 2, runs: 3 },
    ],
  });
  assert.ok(report.usage_days.slice(1).every(item => !item.hours && !item.jobs.length));
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE|_usage|private/u);
});

test("the latest selection counts do not expose raw fetches, URLs, reasons or unvalidated fields", async t => {
  const db = database(t);
  const now = new Date().toISOString();
  const insert = db.sqlite.prepare("INSERT INTO operations_lanes VALUES(?,?,?)");
  const intake = { decisions: 2, included: 1, listing: "success", listed: 20, bodies: 2, incomplete: 3, held: 1 };
  const event = { at: now, status: "partial", listing_success_at: now, intake: { ...intake, url: "PRIVATE" } };
  insert.run("ai", now, JSON.stringify({ gpters: event,
    hermes: { ...event, intake: { ...intake, listing: "PRIVATE" } },
    langchain: { ...event, intake: { ...intake, decisions: 0 } },
    paperclip: { ...event, intake: { ...intake, listed: 100001 } } }));
  const game = { decisions: 7, included: 3, review: 1, duplicates: 1, evaluated_before: 3, variants: 0, unverified_links: 2 };
  insert.run("game", now, JSON.stringify({ pipeline: { ...event, intake: { ...game, title: "PRIVATE" } } }));
  const report = await (await get(db)).json();
  const ai = report.lanes.find(item => item.lane === "ai").events;
  assert.deepEqual(ai.filter(row => row.intake).map(row => row.intake), [{ ...intake, listing_success_at: now }]);
  assert.deepEqual(report.lanes.find(item => item.lane === "game").events[0].intake, game);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
});

test("growth starts after a one-off storage reduction and preserves usage and aggregate-only maintenance", async t => {
  const db = database(t);
  const now = Date.now(), hour = Math.floor(now / 3600000);
  const add = (hours, size) => db.sqlite.prepare("INSERT INTO operations_hourly VALUES (?,?,?,?,?,?,?)")
    .run((hour - hours) % 192, hour - hours, size, 7, 5, 2, new Date(now - hours * 3600000).toISOString());
  add(45, 466000000);
  assert.equal((await (await get(db)).json()).trend, null);
  add(4, 319900000);
  add(24, 319000000);
  db.sqlite.exec("UPDATE collector_history_cursor SET archived_rows=48,enabled=1,secondary_bytes=40000000 WHERE family='crawl'");
  const report = await (await get(db)).json();
  assert.ok(Math.abs(report.trend.bytes_per_day - 1000000) < 1000);
  assert.equal(report.history[0].archived_rows, 48);
  assert.equal(report.history[0].secondary_bytes, 40000000);
  assert.equal(report.history[1].finished, 1);
  assert.ok(db.reads.every(sql => !/collector_history_blocks|ai_practice_held/u.test(sql)));
});

test("operations responds generically when a query fails", async t => {
  const db = database(t);
  db.batch = () => { throw new Error("PRIVATE failure"); };
  const response = await get(db);
  assert.equal(response.status, 500);
  assert.doesNotMatch(await response.text(), /PRIVATE/u);
});

test("list scan depth distinguishes time limits from network failures and hides raw diagnostics", async t => {
  const db = database(t);
  const scan = { reason: "time", pages: 17, posts: 340, target: 360, oldest: 66 };
  const put = (lane, data) => db.sqlite.prepare("INSERT OR REPLACE INTO operations_lanes VALUES (?,?,?)")
    .run(lane, new Date().toISOString(), JSON.stringify(data));
  put("fm", {
    pipeline: { status: "partial", scan },
    "fmkorea-bayern-board": { status: "partial", scan: { ...scan, url: "PRIVATE" } },
    "fmkorea-best-munich-search": { status: "success", scan: { ...scan, reason: "lookback", target: 180 } },
    "dcinside-ai-utilize": { status: "partial", scan },
  });
  put("dc", {
    "dcinside-singularity": { status: "failure", scan: { ...scan, reason: "timeout", pages: 0, posts: 0 } },
    "dcinside-ai-utilize": { status: "partial", scan: { ...scan, target: -1, oldest: 1441 } },
  });
  const report = await (await get(db)).json();
  const readScans = lane => report.lanes.find(row => row.lane === lane).events.map(event => event.scan);
  assert.deepEqual(readScans("fm"), [undefined, scan, { reason: "lookback", pages: 17, posts: 340, target: 180 }, undefined]);
  assert.deepEqual(readScans("dc"), [{ reason: "timeout", pages: 0, posts: 0, target: 360 }, { reason: "time", pages: 17, posts: 340 }]);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
  for (const change of [{ posts: 100001 }, { pages: 0 }, { pages: -1 }, { pages: true }, { pages: 1.5 },
    { reason: "PRIVATE" }, { reason: "lookback" }, { reason: "timeout" }]) {
    put("fm", { "fmkorea-bayern-board": { status: "partial", scan: { ...scan, ...change } } });
    const rows = (await (await get(db)).json()).lanes.find(row => row.lane === "fm").events;
    assert.equal(rows[0].scan, undefined);
  }
});

test("finalization progress exposes only bounded aggregate counts", async t => {
  const db = database(t);
  db.sqlite.prepare("INSERT INTO operations_lanes VALUES (?,?,?)").run("finalize", new Date().toISOString(),
    JSON.stringify({
      "dcinside-singularity": { status: "partial", intervals: 36, unordered: 3, pages: ["PRIVATE"],
        id_window: 4096, open_gaps: 4, unchecked_ids: 81, seen_in_gaps: 34 },
      "dcinside-ai-utilize": { status: "failure", intervals: "PRIVATE", unordered: -1,
        id_window: 2048, open_gaps: 20, unchecked_ids: 19 },
    }));
  const { events } = (await (await get(db)).json()).lanes.find(row => row.lane === "finalize");
  assert.equal(events[0].intervals, 36);
  assert.equal(events[0].unordered, 3);
  assert.deepEqual([events[0].id_window, events[0].open_gaps, events[0].unchecked_ids], [4096, 4, 81]);
  assert.equal(events[0].seen_in_gaps, 34);
  assert.ok(!("id_window" in events[1]) && !("open_gaps" in events[1]) && !("unchecked_ids" in events[1]));
  assert.ok(!("intervals" in events[1]) && !("unordered" in events[1]));
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/u);
});

test("finalization observations must be a subset of the remaining unverified numbers", async t => {
  const db = database(t);
  const statement = db.sqlite.prepare("INSERT OR REPLACE INTO operations_lanes VALUES (?,?,?)");
  for (const seen of [0, 5, -1, 6, "3", true, 1.1, null]) {
    statement.run("finalize", new Date().toISOString(), JSON.stringify({
      "dcinside-singularity": { status: "partial", id_window: 100, open_gaps: 1, unchecked_ids: 5, seen_in_gaps: seen },
    }));
    const { events } = (await (await get(db)).json()).lanes.find(row => row.lane === "finalize");
    assert.equal(events[0].seen_in_gaps, [0, 5].includes(seen) ? seen : undefined);
  }
});
