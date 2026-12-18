import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

const authSource = await readFile(
  new URL("../functions/api/_auth.js", import.meta.url),
  "utf8"
);
const authDataUrl = `data:text/javascript;base64,${Buffer.from(authSource).toString("base64")}`;
const auth = await import(authDataUrl);
const source = (await readFile(
  new URL("../functions/api/game-news/[[path]].js", import.meta.url),
  "utf8"
)).replace('"../_auth.js"', `"${authDataUrl}"`)
  .replace('"../../_post-archive.js"', JSON.stringify(new URL("../functions/_post-archive.js", import.meta.url).href));
const api = await import(
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
);
const sessionSecret = auth.encodeBase64Url(new Uint8Array(32).fill(7));
const adminToken = await auth.createSessionToken(
  { TC_AUTH_SESSION_SECRET: sessionSecret },
  auth.AUTH_STATE_ADMIN
);

function compact(sql) {
  return sql.replace(/\s+/gu, " ").trim();
}

class MockStatement {
  constructor(db, sql) {
    this.db = db;
    this.sql = compact(sql);
    this.values = [];
  }

  bind(...values) {
    this.values = values;
    return this;
  }

  async all() {
    return { results: this.db.all(this.sql, this.values) };
  }

  async run() {
    return this.db.run(this.sql, this.values);
  }
}

class MockDatabase {
  constructor() {
    this.postKey = "a".repeat(32);
    this.urlHash = "b".repeat(64);
    this.post = {
      id: 1,
      external_post_id: this.postKey,
      canonical_post_key: `game-news:${this.urlHash}`,
      archive_key: "game-news",
      status: "active",
      title: "테스트 게임 기사",
      post_url: "https://example.com/article",
      subject: "industry",
      last_seen_at: "2026-08-15T00:00:00Z",
    };
    this.candidate = {
      id: 7,
      url_sha256: this.urlHash,
      current_evaluation_id: 9,
    };
    this.feedback = [];
    this.visibility = [];
    this.rules = [];
    this.archiveStats = {
      active_post_count: 1,
      subject_options_json: '["industry"]',
      stats_version: 1,
    };
    this.subjectStats = new Map([["industry", 1]]);
    this.beforeBatch = null;
    this.batchCount = 0;
  }

  prepare(sql) {
    return new MockStatement(this, sql);
  }

  async batch(statements) {
    this.batchCount += 1;
    if (this.beforeBatch) {
      const callback = this.beforeBatch;
      this.beforeBatch = null;
      callback();
    }
    const results = [];
    for (const statement of statements) {
      results.push(await statement.run());
    }
    return results;
  }

  all(sql, values) {
    if (sql.includes("FROM posts AS p") && sql.includes("LIMIT 2")) {
      if (values[0] !== this.post.external_post_id) return [];
      return [{
        post_id: this.post.id,
        post_key: this.post.external_post_id,
        status: this.post.status,
        title: this.post.title,
        post_url: this.post.post_url,
        subject: this.post.subject,
        last_seen_at: this.post.last_seen_at,
        candidate_id: this.candidate.id,
        evaluation_id: this.candidate.current_evaluation_id,
      }];
    }
    if (sql.includes("LEFT JOIN game_news_feedback AS f")) {
      const actor = values[0];
      return values.slice(1).filter((key) => key === this.post.external_post_id).map((key) => {
        const latest = this.feedback.filter(
          (entry) => entry.candidate_id === this.candidate.id && entry.actor === actor
        ).at(-1);
        return {
          post_key: key,
          rating_level: latest?.feedback_type === "clear" ? null : latest?.rating_level ?? null,
          feedback_version: latest?.id ?? 0,
          reason_code: latest?.reason_code ?? null,
          hidden: this.post.status === "hidden" ? 1 : 0,
        };
      });
    }
    if (sql.includes("FROM game_news_feedback WHERE idempotency_key")) {
      return this.feedback.filter((entry) => entry.idempotency_key === values[0]);
    }
    if (sql.startsWith("INSERT INTO game_news_feedback")) {
      if (this.feedback.some((entry) => entry.idempotency_key === values[7])) return [];
      const row = {
        id: this.feedback.length + 1,
        candidate_id: values[0],
        evaluation_id: values[1],
        feedback_type: values[2],
        rating_level: values[3],
        reason_code: values[4],
        note: values[5],
        actor: values[6],
        idempotency_key: values[7],
        created_at: values[8],
      };
      this.feedback.push(row);
      return [{ id: row.id }];
    }
    if (sql.includes("FROM posts") && sql.includes("status = 'hidden'")) {
      return this.post.status === "hidden" ? [{
        post_key: this.post.external_post_id,
        title: this.post.title,
        post_url: this.post.post_url,
        subject: this.post.subject,
        last_seen_at: this.post.last_seen_at,
      }] : [];
    }
    if (sql.includes("FROM game_news_visibility_events WHERE idempotency_key")) {
      return this.visibility.filter((entry) => entry.idempotency_key === values[0]);
    }
    if (sql.startsWith("INSERT INTO game_news_visibility_events")) {
      if (this.visibility.some((entry) => entry.idempotency_key === values[4])) return [];
      const row = {
        id: this.visibility.length + 1,
        candidate_id: values[0],
        evaluation_id: values[1],
        action: values[2],
        actor: values[3],
        idempotency_key: values[4],
        created_at: values[5],
      };
      this.visibility.push(row);
      return [{ id: row.id }];
    }
    if (sql.includes("FROM archive_subject_stats")) {
      const count = this.subjectStats.get(values[0]);
      return count === undefined ? [] : [{ active_post_count: count }];
    }
    if (sql.includes("FROM game_news_manual_rule_events AS r")) {
      const latest = this.rules.filter((entry) => entry.rule_key === values[0]).at(-1);
      return latest ? [{
        rule_event_id: latest.id,
        action: latest.action,
        rule_text: latest.rule_text,
        created_at: latest.created_at,
      }] : [];
    }
    if (sql.includes("FROM game_news_manual_rule_events WHERE idempotency_key")) {
      return this.rules.filter((entry) => entry.idempotency_key === values[0]);
    }
    if (sql.startsWith("INSERT INTO game_news_manual_rule_events")) {
      if (this.rules.some((entry) => entry.idempotency_key === values[5])) return [];
      const currentVersion = this.rules
        .filter((entry) => entry.rule_key === values[7])
        .at(-1)?.id ?? 0;
      if (currentVersion !== values[8]) return [];
      const row = {
        id: this.rules.length + 1,
        rule_key: values[0],
        action: values[1],
        rule_text: values[2],
        strength: values[3],
        actor: values[4],
        idempotency_key: values[5],
        created_at: values[6],
      };
      this.rules.push(row);
      return [{ id: row.id }];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  }

  run(sql, values) {
    const guardMatches = (postId, status, subject) => (
      postId === this.post.id
      && status === this.post.status
      && subject === this.post.subject
    );
    if (sql.startsWith("UPDATE archive_stats SET active_post_count")) {
      const changed = guardMatches(values[2], values[3], values[4]);
      if (changed) {
        this.archiveStats.active_post_count += values[0];
        this.archiveStats.stats_version += 1;
      }
      return { success: true, meta: { changes: changed ? 1 : 0 } };
    }
    if (sql.startsWith("INSERT INTO archive_subject_stats")) {
      const changed = guardMatches(values[2], values[3], values[4]);
      if (changed) {
        this.subjectStats.set(values[0], (this.subjectStats.get(values[0]) || 0) + 1);
      }
      return { success: true, meta: { changes: changed ? 1 : 0 } };
    }
    if (sql.startsWith("UPDATE archive_subject_stats")) {
      const changed = guardMatches(values[2], values[3], values[4]);
      if (changed) {
        this.subjectStats.set(values[1], (this.subjectStats.get(values[1]) || 0) - 1);
      }
      return { success: true, meta: { changes: changed ? 1 : 0 } };
    }
    if (sql.startsWith("DELETE FROM archive_subject_stats")) {
      const changed = guardMatches(values[1], values[2], values[3])
        && this.subjectStats.get(values[0]) === 0;
      if (changed) {
        this.subjectStats.delete(values[0]);
      }
      return { success: true, meta: { changes: changed ? 1 : 0 } };
    }
    if (sql.startsWith("UPDATE archive_stats SET subject_options_json")) {
      const changed = guardMatches(values[0], values[1], values[2]);
      if (changed) {
        this.archiveStats.subject_options_json = JSON.stringify(
          [...this.subjectStats.keys()]
            .filter((subject) => subject.length <= 100)
            .sort()
            .slice(0, 100)
        );
      }
      return { success: true, meta: { changes: changed ? 1 : 0 } };
    }
    if (sql.startsWith("UPDATE posts SET status")) {
      assert.equal(values[1], this.post.id);
      const changed = values.length < 3
        || guardMatches(values[1], values[2], values[3]);
      if (changed) {
        this.post.status = values[0];
      }
      return { success: true, meta: { changes: changed ? 1 : 0 } };
    }
    throw new Error(`Unexpected run SQL: ${sql}`);
  }
}

function request(resource, {
  method = "GET",
  body,
  headers = {},
  db,
  authenticated = true,
} = {}) {
  const requestHeaders = new Headers({ accept: "application/json", ...headers });
  if (authenticated) {
    requestHeaders.set("Cookie", `${auth.ADMIN_COOKIE}=${adminToken}`);
  }
  if (body !== undefined) {
    requestHeaders.set("Content-Type", "application/json");
  }
  const req = new Request(`https://todaycommunity.example/api/game-news/${resource}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (method === "POST" ? api.onRequestPost : api.onRequestGet)({
    request: req,
    env: { DB: db, TC_AUTH_SESSION_SECRET: sessionSecret },
  });
}

async function body(response) {
  return response.json();
}

const writeHeaders = {
  Origin: "https://todaycommunity.example",
  "Sec-Fetch-Site": "same-origin",
  "X-TodayCommunity-Write": "1",
};

test("feedback seeks requested posts and full candidate hashes while preserving owner state", async t => {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(await readFile(new URL("../cloudflare/schema.sql", import.meta.url), "utf8"));
  const hash = "a".repeat(64);
  const legacyKey = "b".repeat(32);
  const wrongPrefix = "c".repeat(32);
  sqlite.prepare(`INSERT INTO game_news_candidates
    (canonical_url,url_sha256,source_key,title,publisher,topic,summary,discovery_reason,
     first_seen_at,last_seen_at,first_run_id,last_run_id)
    VALUES ('https://example.test/game',?,'game-news-inven','title','publisher','topic',
            'summary','reason','now','now','run','run')`).run(hash);
  const insert = sqlite.prepare(`INSERT INTO posts
    (source_key,archive_key,external_post_id,canonical_post_key,post_url,title,
     created_at,created_at_raw,fetched_at,first_seen_at,last_seen_at,qualifies_by,status)
    VALUES ('game-news-inven','game-news',?,?,'https://example.test/game','title',
            '2026-08-09T00:00:00Z','now','now','now','now','test','hidden')`);
  insert.run(legacyKey, `game-news:${hash}`);
  insert.run(wrongPrefix, `bad-newsx:${hash}`);
  sqlite.exec(`INSERT INTO game_news_feedback
    (candidate_id,feedback_type,actor,idempotency_key,created_at,reason_code) VALUES
    (1,'like','owner:primary-v1','first','now',NULL),
    (1,'clear','owner:primary-v1','second','now','cleared'),
    (1,'dislike','other','third','now',NULL)`);

  let plan;
  const bindings = [];
  let writeLookupPlan;
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          assert.ok(args.length <= 100, "D1 accepts at most 100 parameters per statement");
          bindings.push(args.length);
          const steps = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args);
          plan = steps.map(row => row.detail).join("\n");
          if (sql.includes("LIMIT 2")) writeLookupPlan = plan;
          return { all: () => ({ results: sqlite.prepare(sql).all(...args) }) };
        },
      };
    },
  };
  const keys = [wrongPrefix, legacyKey];
  const params = new URLSearchParams(keys.map(key => ["post_key", key]));
  const response = await request(`feedback?${params}`, { db });
  assert.equal(response.status, 200);
  assert.deepEqual((await body(response)).items, [
    { post_key: wrongPrefix, rating_level: null, feedback_version: 0, reason_code: null, hidden: false },
    { post_key: legacyKey, rating_level: null, feedback_version: 2, reason_code: "cleared", hidden: true },
  ]);
  assert.match(plan, /SEARCH p .*idx_game_posts_feedback_key .*external_post_id=\?/u);
  assert.match(plan, /SEARCH c .*url_sha256=\?/u);
  const full = Array.from({ length: 98 }, (_, i) => i.toString(16).padStart(32, "0")).concat(keys);
  const page = values => request(`feedback?${new URLSearchParams(values.map(key => ["post_key", key]))}`, { db });
  const smaller = await page(full.slice(1));
  assert.equal(smaller.status, 200);
  assert.equal(bindings.at(-1), 100);
  const largest = await page(full);
  assert.equal(largest.status, 200);
  assert.equal(bindings.at(-1), 2);
  assert.equal(largest.headers.get("Cache-Control"), "private, no-store");
  const result = (await body(largest)).items;
  assert.deepEqual(result.map(row => row.post_key), full);
  assert.deepEqual(result.slice(1), (await body(smaller)).items);
  assert.equal(result.at(-1).hidden, true);
  assert.equal(result.at(-1).reason_code, "cleared");
  assert.equal(result.at(-2).feedback_version, 0);
  assert.match(plan, /SEARCH p .*idx_game_posts_feedback_key .*external_post_id=\?/u);
  assert.match(plan, /SEARCH c .*url_sha256=\?/u);
  const queries = bindings.length;
  assert.equal((await page([...full, "d".repeat(32)])).status, 400);
  assert.equal(bindings.length, queries);
  const writeRating = postKey => request("feedback", {
    method: "POST", headers: writeHeaders, db,
    body: { post_key: postKey, rating_level: 1, idempotency_key: "write-lookup-regression" },
  });
  assert.equal((await writeRating(wrongPrefix)).status, 404);
  const rated = await writeRating(legacyKey);
  assert.equal(rated.status, 201);
  assert.equal((await body(rated)).item.rating_level, 1);
  assert.match(writeLookupPlan, /SEARCH p .*idx_game_posts_feedback_key .*external_post_id=\?/u);
  assert.match(writeLookupPlan, /SEARCH c .*url_sha256=\?/u);
});

test("hidden count is private, bounded like the list, and does not load article content", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`CREATE TABLE posts (
    archive_key TEXT, status TEXT, external_post_id TEXT, title TEXT,
    post_url TEXT, subject TEXT, last_seen_at TEXT, id INTEGER PRIMARY KEY
  )`);
  const migration = await readFile(new URL("../cloudflare/migrations/017_game_news_hidden_index.sql", import.meta.url), "utf8");
  sqlite.exec(migration);
  sqlite.exec(migration);
  let queries = 0;
  const plans = [];
  const db = { prepare(sql) { return {
    bind() { return this; },
    async all() {
      queries += 1;
      plans.push(sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail).join("\n"));
      return { results: sqlite.prepare(sql).all() };
    },
  }; } };
  try {
    const denied = await request("hidden?count_only=1", { db, authenticated: false });
    assert.equal(denied.status, 401);
    assert.equal(queries, 0);
    assert.deepEqual(await body(await request("hidden?count_only=1", { db })), { count: 0 });
    const insert = sqlite.prepare("INSERT INTO posts(archive_key,status,title) VALUES (?,?,?)");
    for (let i = 0; i < 205; i++) insert.run("game-news", "hidden", "private content");
    insert.run("game-news", "active", "visible");
    insert.run("another-archive", "hidden", "unrelated");
    const counted = await request("hidden?count_only=1", { db });
    assert.match(counted.headers.get("cache-control"), /private, no-store/);
    assert.deepEqual(await body(counted), { count: 200 });
    assert.equal((await body(await request("hidden", { db }))).items.length, 200);
    assert.ok(plans.every(plan => plan.includes("idx_posts_game_news_hidden")));
    assert.ok(plans.every(plan => !plan.includes("TEMP B-TREE")));
  } finally {
    sqlite.close();
  }
});

test("exposes guest and admin states through one authentication boundary", async () => {
  const guestResponse = await request("session", { authenticated: false });
  assert.equal(guestResponse.status, 200);
  const guest = await body(guestResponse);
  assert.equal(guest.authentication, "guest");
  assert.equal(guest.actor, null);
  assert.equal(guest.capabilities.rate, false);

  const response = await request("session");
  assert.equal(response.status, 200);
  const payload = await body(response);
  assert.equal(payload.authentication, "admin");
  assert.equal(payload.actor, "owner:primary-v1");
  assert.deepEqual(payload.capabilities, {
    rate: true,
    hide: true,
    manage_rules: true,
    manage_auth: true,
  });
  assert.match(response.headers.get("cache-control"), /no-store/);
});

test("denies owner reads and writes to guests", async () => {
  const db = new MockDatabase();
  const readResponse = await request("feedback", { db, authenticated: false });
  assert.equal(readResponse.status, 401);

  const writeResponse = await request("feedback", {
    method: "POST",
    body: {
      post_key: db.postKey,
      rating_level: 1,
      idempotency_key: "feedback:guest-denied",
    },
    headers: writeHeaders,
    db,
    authenticated: false,
  });
  assert.equal(writeResponse.status, 401);
  assert.equal(db.feedback.length, 0);

  const preferenceRead = await request("preferences", { db, authenticated: false });
  assert.equal(preferenceRead.status, 401);
  const preferenceWrite = await request("preferences", {
    method: "POST",
    body: {
      content: "LCK 기사는 큰 사건만 수집한다.",
      base_version: 0,
      idempotency_key: "preference:guest-denied",
    },
    headers: writeHeaders,
    db,
    authenticated: false,
  });
  assert.equal(preferenceWrite.status, 401);
  assert.equal(db.rules.length, 0);
});

test("records four-level feedback and handles exact idempotent retries", async () => {
  const db = new MockDatabase();
  const feedbackBody = {
    post_key: db.postKey,
    rating_level: -2,
    reason_code: null,
    actor: "client-supplied-actor-is-ignored",
    idempotency_key: "feedback:1234567890abcdef",
  };
  const first = await request("feedback", {
    method: "POST", body: feedbackBody, headers: writeHeaders, db,
  });
  assert.equal(first.status, 201);
  assert.equal((await body(first)).item.rating_level, -2);
  assert.equal(db.feedback[0].actor, "owner:primary-v1");
  const retry = await request("feedback", {
    method: "POST", body: feedbackBody, headers: writeHeaders, db,
  });
  assert.equal(retry.status, 201);
  assert.equal(db.feedback.length, 1);

  const conflict = await request("feedback", {
    method: "POST",
    body: { ...feedbackBody, rating_level: 2 },
    headers: writeHeaders,
    db,
  });
  assert.equal(conflict.status, 409);
});

test("requires the explicit same-origin write contract", async () => {
  const db = new MockDatabase();
  const response = await request("feedback", {
    method: "POST",
    body: {
      post_key: db.postKey,
      rating_level: 1,
      idempotency_key: "feedback:missing-header",
    },
    db,
  });
  assert.equal(response.status, 403);
  assert.equal(db.feedback.length, 0);
});

test("keeps X visibility separate, reversible, and globally projected", async () => {
  const db = new MockDatabase();
  const hidden = await request("visibility", {
    method: "POST",
    body: {
      post_key: db.postKey,
      action: "hide",
      idempotency_key: "visibility:hide:123456",
    },
    headers: writeHeaders,
    db,
  });
  assert.equal(hidden.status, 201);
  assert.equal(db.post.status, "hidden");
  assert.equal(db.archiveStats.active_post_count, 0);
  assert.equal(db.archiveStats.subject_options_json, "[]");
  assert.equal(db.subjectStats.size, 0);
  assert.equal(db.feedback.length, 0);
  assert.equal((await body(await request("hidden", { db }))).items.length, 1);

  const hiddenRetry = await request("visibility", {
    method: "POST",
    body: {
      post_key: db.postKey,
      action: "hide",
      idempotency_key: "visibility:hide:123456",
    },
    headers: writeHeaders,
    db,
  });
  assert.equal(hiddenRetry.status, 201);
  assert.equal(db.archiveStats.active_post_count, 0);
  assert.equal(db.archiveStats.stats_version, 2);

  const restored = await request("visibility", {
    method: "POST",
    body: {
      post_key: db.postKey,
      action: "restore",
      idempotency_key: "visibility:restore:1234",
    },
    headers: writeHeaders,
    db,
  });
  assert.equal(restored.status, 201);
  assert.equal(db.post.status, "active");
  assert.equal(db.archiveStats.active_post_count, 1);
  assert.equal(db.archiveStats.subject_options_json, '["industry"]');
  assert.equal(db.subjectStats.get("industry"), 1);
  assert.equal((await body(await request("hidden", { db }))).items.length, 0);
});

test("retries owner visibility after a concurrent projection changes subject", async () => {
  const db = new MockDatabase();
  db.beforeBatch = () => {
    db.post.subject = "release";
    db.subjectStats = new Map([["release", 1]]);
    db.archiveStats.subject_options_json = '["release"]';
    db.archiveStats.stats_version += 1;
  };

  const hidden = await request("visibility", {
    method: "POST",
    body: {
      post_key: db.postKey,
      action: "hide",
      idempotency_key: "visibility:hide:subject-race",
    },
    headers: writeHeaders,
    db,
  });

  assert.equal(hidden.status, 201);
  assert.equal(db.batchCount, 2);
  assert.equal(db.post.status, "hidden");
  assert.equal(db.post.subject, "release");
  assert.equal(db.archiveStats.active_post_count, 0);
  assert.equal(db.archiveStats.subject_options_json, "[]");
  assert.equal(db.subjectStats.size, 0);

  db.beforeBatch = () => {
    db.post.subject = "patch";
    db.archiveStats.stats_version += 1;
  };
  const restored = await request("visibility", {
    method: "POST",
    body: {
      post_key: db.postKey,
      action: "restore",
      idempotency_key: "visibility:restore:subject-race",
    },
    headers: writeHeaders,
    db,
  });

  assert.equal(restored.status, 201);
  assert.equal(db.batchCount, 4);
  assert.equal(db.post.status, "active");
  assert.equal(db.post.subject, "patch");
  assert.equal(db.archiveStats.active_post_count, 1);
  assert.equal(db.archiveStats.subject_options_json, '["patch"]');
  assert.equal(db.subjectStats.get("patch"), 1);
});

test("loads, versions, clears, and conflict-checks one preference document", async () => {
  const db = new MockDatabase();
  const emptyResponse = await request("preferences", { db });
  assert.equal(emptyResponse.status, 200);
  assert.deepEqual((await body(emptyResponse)).document, {
    content: "",
    version: 0,
    updated_at: null,
    max_length: 1000,
  });

  const setBody = {
    content: "LCK 기사는 큰 사건만 수집해줘.",
    base_version: 0,
    idempotency_key: "preference:set:1234567890",
  };
  const setResponse = await request("preferences", {
    method: "POST",
    body: setBody,
    headers: writeHeaders,
    db,
  });
  assert.equal(setResponse.status, 201);
  const setDocument = (await body(setResponse)).document;
  assert.equal(setDocument.content, "LCK 기사는 큰 사건만 수집해줘.");
  assert.equal(setDocument.version, 1);
  assert.equal(db.rules[0].rule_key, "owner-preferences-document-v1");
  assert.equal(db.rules[0].actor, "owner:primary-v1");

  const retryResponse = await request("preferences", {
    method: "POST",
    body: setBody,
    headers: writeHeaders,
    db,
  });
  assert.equal(retryResponse.status, 201);
  assert.equal((await body(retryResponse)).document.version, 1);
  assert.equal(db.rules.length, 1);

  const oversizedResponse = await request("preferences", {
    method: "POST",
    body: {
      content: "가".repeat(1001),
      base_version: 1,
      idempotency_key: "preference:oversized:1234",
    },
    headers: writeHeaders,
    db,
  });
  assert.equal(oversizedResponse.status, 400);
  assert.equal(db.rules.length, 1);

  const editResponse = await request("preferences", {
    method: "POST",
    body: {
      content: "LCK를 포함한 e스포츠 기사는 큰 사건만 수집해줘.",
      base_version: 1,
      idempotency_key: "preference:edit:12345678",
    },
    headers: writeHeaders,
    db,
  });
  assert.equal(editResponse.status, 201);
  assert.equal((await body(editResponse)).document.version, 2);

  const conflictResponse = await request("preferences", {
    method: "POST",
    body: {
      content: "오래된 화면의 덮어쓰기",
      base_version: 1,
      idempotency_key: "preference:stale:1234567",
    },
    headers: writeHeaders,
    db,
  });
  assert.equal(conflictResponse.status, 409);
  assert.match((await body(conflictResponse)).error, /다른 기기/);
  assert.equal(db.rules.length, 2);

  const clearResponse = await request("preferences", {
    method: "POST",
    body: {
      content: "   ",
      base_version: 2,
      idempotency_key: "preference:clear:123456",
    },
    headers: writeHeaders,
    db,
  });
  assert.equal(clearResponse.status, 201);
  assert.equal((await body(clearResponse)).document.content, "");
  assert.equal((await body(await request("preferences", { db }))).document.version, 3);
});

test("DC exclusion and discovery documents require authentication and independent revisions", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(await readFile(new URL("../cloudflare/schema.sql", import.meta.url), "utf8"));
  const db = { prepare(sql) { return { bind(...args) { return {
    all: () => ({ results: sqlite.prepare(sql).all(...args) }),
  }; } }; } };
  try {
    for (const key of ["dc-exclusions", "dc-preferences"]) {
      assert.equal((await request(key, {db, authenticated: false})).status, 401);
      const save = (content, requestKey, version = 0) => request(key, {db, method: "POST", headers: writeHeaders,
        body: {content, base_version: version, idempotency_key: requestKey}});
      const token = "dc-rule-test-" + key;
      assert.equal((await save(key, token)).status, 201);
      assert.equal((await save(key, token)).status, 201);
      assert.equal((await save("stale", token + "-stale")).status, 409);
      assert.equal((await body(await request(key, {db}))).document.content, key);
    }
    assert.equal((await body(await request("preferences", {db}))).document.content, "");
  } finally {
    sqlite.close();
  }
});


test("private DC exclusions page seeks by gallery and returns only confirmed unpublished mandatory decisions", async () => {
  const sqlite = new DatabaseSync(":memory:");
  const plans = [];
  const db = { prepare(sql) { return { bind(...args) { return {
    all() {
      plans.push(sqlite.prepare("EXPLAIN QUERY PLAN " + sql).all(...args).map(row => row.detail).join("\n"));
      return { results: sqlite.prepare(sql).all(...args) };
    },
  }; } }; } };
  try {
    sqlite.exec(await readFile(new URL("../cloudflare/schema.sql", import.meta.url), "utf8"));
    const target = "dcinside-singularity";
    const stamp = "2026-12-03T00:00:00Z";
    const resource = "dc-excluded-posts?target=" + target;
    const guest = await request(resource, { db, authenticated: false });
    assert.equal(guest.status, 401);
    assert.match(guest.headers.get("Cache-Control"), /private, no-store/u);
    assert.equal(plans.length, 0);
    for (const key of ["dc-excluded-posts", "dc-excluded-posts?target=all", resource + "&cursor=123"]) {
      assert.equal((await request(key, { db })).status, 400);
    }
    assert.deepEqual(await body(await request(resource, { db })), { items: [], next_cursor: null });
    const record = sqlite.prepare("INSERT INTO dc_curation_queue(source_key,external_post_id,stage,payload,available_at) VALUES(?,?,?,?,?)");
    for (let i = 100; i < 133; i++) {
      record.run(target, String(i), "excluded", JSON.stringify({ title: "글 " + i, qualifies_by: "subject" }), stamp);
    }
    record.run("dcinside-ai-utilize", "131", "excluded", '{"title":"다른 갤","qualifies_by":"comments"}', stamp);
    record.run(target, "32", "review", '{"title":"보류","qualifies_by":"subject"}', stamp);
    record.run(target, "33", "excluded", '{"title":"일반","qualifies_by":"none"}', stamp);
    record.run(target, "34", "excluded", null, stamp);
    sqlite.exec(`INSERT OR IGNORE INTO sources(source_key,site_name,board_name,board_url)
      VALUES('dcinside-singularity','test','test','https://example.org');
      INSERT INTO posts(source_key,external_post_id,post_url,title,created_at,created_at_raw,fetched_at,first_seen_at,last_seen_at,qualifies_by)
      VALUES('dcinside-singularity','130','https://example.org','게시됨','2026-12-03T00:00:00Z','today','today','today','today','subject');
      INSERT INTO posts(source_key,external_post_id,canonical_post_key,post_url,title,created_at,created_at_raw,fetched_at,first_seen_at,last_seen_at,qualifies_by)
      VALUES('dcinside-singularity','another-id','dcinside:thesingularity:129','https://example.org','게시됨','2026-12-03T00:00:00Z','today','today','today','today','subject');
      WITH RECURSIVE seq(i) AS (VALUES(1000) UNION ALL SELECT i+1 FROM seq WHERE i<10999)
        INSERT INTO dc_curation_queue(source_key,external_post_id,stage,available_at)
        SELECT 'dcinside-singularity',cast(i as text),'skipped','2026-12-03T00:00:00Z' FROM seq`);
    // A real non-admin secret-link identity passes the same capability check as the rules dialog.
    sqlite.prepare("INSERT INTO auth_secret_links(id,token_hash,label,created_at) VALUES(1,?,?,?)")
      .run("a".repeat(64), "test", stamp);
    const token = await auth.createSessionToken({ TC_AUTH_SESSION_SECRET: sessionSecret }, auth.AUTH_STATE_AUTHENTICATED, 1);
    const owner = { db, authenticated: false, headers: { Cookie: `${auth.AUTHENTICATED_COOKIE}=${token}` } };
    const first = await body(await request(resource, owner));
    const second = await body(await request(resource + "&cursor=" + encodeURIComponent(first.next_cursor), owner));
    // This page contains two later publications and a legacy non-mandatory row.
    assert.equal(first.items.length, 27);
    assert.equal(second.items.length, 4);
    assert.equal(second.next_cursor, null);
    const all = [...first.items, ...second.items];
    assert.equal(new Set(all.map(post => post.post_url)).size, 31);
    assert.deepEqual(all[0], { title: "글 132", post_url: "https://gall.dcinside.com/mgallery/board/view/?id=thesingularity&no=132" });
    assert.deepEqual(all.map(post => post.title), Array.from({length: 33}, (_, i) => 132 - i)
      .filter(i => i !== 130 && i !== 129).map(i => "글 " + i));
    const other = await body(await request("dc-excluded-posts?target=dcinside-agent-stack", owner));
    assert.deepEqual(other.items, [{title: "다른 갤", post_url: "https://gall.dcinside.com/mgallery/board/view/?id=ai_utilize&no=131"}]);
    for (const plan of plans.filter(text => text.includes("SEARCH q") || text.includes("SCAN q"))) {
      assert.match(plan, /SEARCH q USING INDEX idx_dc_curation_pending/u);
      assert.match(plan, /SEARCH p USING COVERING INDEX/u);
      assert.doesNotMatch(plan, /USE TEMP B-TREE/u);
    }
    sqlite.prepare("UPDATE auth_secret_links SET revoked_at=? WHERE id=1").run(stamp);
    assert.equal((await request(resource, owner)).status, 401);
    assert.equal((await request(resource, { db, method: "POST", headers: writeHeaders })).status, 404);
  } finally {
    sqlite.close();
  }
});
