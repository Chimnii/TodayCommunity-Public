import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { hydratePosts, PostArchiveUnavailable } from "../functions/_post-archive.js";
import { onRequestGet } from "../functions/api/archive.js";
import { onRequestGet as management } from "../functions/api/game-news/[[path]].js";
import { fixture, request as favorites } from "./helpers/favorites-fixture.mjs";

const digest = data => createHash("sha256").update(data).digest("base64url");
const columns = ["post_url", "created_at_raw", "fetched_at", "qualifies_by",
  "summary", "publisher", "content_kind", "evidence_level"];

async function setup(t) {
  const f = await fixture(76);
  const target = new DatabaseSync(":memory:");
  t.after(() => { f.sqlite.close(); target.close(); });
  target.exec("CREATE TABLE post_documents (digest TEXT PRIMARY KEY, data TEXT NOT NULL) WITHOUT ROWID");
  f.sqlite.exec("UPDATE posts SET summary='원본 요약 😎', publisher='발행처', content_kind='기사', evidence_level='본문' WHERE id<=12");
  const reads = [];
  f.env.POST_ARCHIVE = {
    prepare(sql) {
      return { bind(input) { return { async all() {
        reads.push(JSON.parse(input).length);
        return { results: target.prepare(sql).all(input) };
      } }; } };
    },
  };
  const move = id => {
    const row = f.sqlite.prepare("SELECT * FROM posts WHERE id=?").get(id);
    const data = JSON.stringify({ v: 1, post_id: id, ...row, title: "ignore stale title", status: "hidden",
      internal_only: "never copy extra fields", comments: -1 });
    const address = digest(data);
    target.prepare("INSERT INTO post_documents VALUES(?,?)").run(address, data);
    f.sqlite.prepare("UPDATE posts SET post_url=?,summary=NULL,publisher=NULL,content_kind=NULL,evidence_level=NULL,created_at_raw='',fetched_at='',qualifies_by='' WHERE id=?")
      .run("d1p1:" + address, id);
    return address;
  };
  const archive = async query => {
    const result = await onRequestGet({ env: f.env, request: new Request("https://example.com/api/archive?" + query,
      { headers: { "cache-control": "no-cache" } }) });
    return { status: result.status, headers: result.headers, body: await result.json() };
  };
  const hidden = async (who, count = "") => {
    const response = await management({ env: f.env, request: new Request("https://example.com/api/game-news/hidden" + count,
      { headers: { Cookie: f.cookies[who] } }) });
    return { status: response.status, body: await response.json() };
  };
  return { ...f, archive, hidden, move, reads, target };
}

test("public order, mixed pages and exact filters are identical, reading only visible older rows", async t => {
  const f = await setup(t);
  const params = ["target=all&page=1", "target=all&page=3", "target=dcinside-singularity&page=2",
    "target=game-news&sort=comments&page=2", "target=all&q=테스트%2012", "target=all&q=missing"];
  const originals = [];
  for (const query of params) {
    const result = await f.archive(query);
    assert.equal(result.status, 200);
    originals.push(result.body.posts);
  }
  for (let i = 1; i <= 12; i++) f.move(i);
  for (let i = 0; i < params.length; i++) {
    f.reads.length = 0;
    const result = await f.archive(params[i]);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.posts, originals[i]);
    const old = originals[i].filter(row => row.post_id <= 12).length;
    assert.deepEqual(f.reads, old ? [old] : []);
  }
  assert.equal(originals[1].filter(row => row.post_id <= 12).length, 12);
  assert.equal(originals[4].length, 1);
  assert.equal(originals[5].length, 0);
});

test("favorites authenticate first, owner hidden links stay private and counts never resolve details", async t => {
  const f = await setup(t);
  f.sqlite.exec("INSERT INTO shared_favorites(post_id) VALUES(2)");
  const expected = (await favorites(f)).body.posts;
  assert.equal(expected.length, 1);
  f.move(2);
  assert.equal((await favorites(f, { who: "guest" })).status, 401);
  assert.deepEqual((await favorites(f, { query: "ids=2" })).body.post_ids, [2]);
  assert.deepEqual(f.reads, []);
  assert.deepEqual((await favorites(f)).body.posts, expected);
  assert.deepEqual(f.reads, [1]);
  f.sqlite.exec("UPDATE posts SET status='hidden' WHERE id=2");
  assert.deepEqual((await favorites(f)).body.posts, []);
  assert.equal((await f.archive("target=all&q=테스트%202%20")).body.posts.some(p => p.post_id === 2), false);
  assert.ok((await f.hidden("guest")).status >= 400);
  assert.equal((await f.hidden("admin", "?count_only=1")).body.count, 1);
  assert.deepEqual(f.reads, [1]);
  const items = (await f.hidden("admin")).body.items;
  assert.equal(items[0].post_url, expected[0].post_url);
  assert.equal(items[0].post_id, undefined);
  assert.equal(items[0].summary, undefined);
  assert.deepEqual((await f.hidden("secret1")).body.items, items);
  assert.deepEqual(f.reads, [1, 1, 1]);
});

test("cold failures do not break the latest feed, leak pointers or return incomplete older lists", async t => {
  const f = await setup(t);
  const key = f.move(1);
  f.sqlite.exec("INSERT INTO shared_favorites(post_id) VALUES(1)");
  const store = f.env.POST_ARCHIVE;
  for (const damage of ["off", "corrupt", "missing"]) {
    if (damage === "off") delete f.env.POST_ARCHIVE;
    else {
      f.env.POST_ARCHIVE = store;
      f.target.exec(damage === "missing" ? "DELETE FROM post_documents" : "UPDATE post_documents SET data='{}'");
    }
    assert.equal((await f.archive("target=all")).status, 200);
    const response = await f.archive("target=all&page=3");
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.body.posts, undefined);
    assert.ok(!JSON.stringify(response.body).includes(key));
    assert.equal((await favorites(f)).status, 503);
  }
});

test("wrong identity, invalid URLs or a malformed row cannot overwrite a projection", async () => {
  const doc = { ...Object.fromEntries(columns.map(k => [k, "ok"])),
    v: 1, post_id: 1, external_post_id: "external", archive_key: "game-news", source_key: "fixture",
    post_url: "https://example.org/post", title: "ignore" };
  for (const bad of [{ post_id: 2 }, { external_post_id: "other" }, { archive_key: "other" },
    { source_key: "other" }, { summary: {} }, { post_url: "javascript:void(0)" },
    { post_url: "https://reader@example.org" }, { post_url: "https://example.org/ and" }, { v: 2 }]) {
    const data = JSON.stringify({ ...doc, ...bad });
    const key = digest(data);
    const result = { results: [{ data, digest: key }] };
    const db = { prepare: () => ({ bind: () => ({ all: async () => result }) }) };
    const rows = [{ ...doc, post_url: "d1p1:" + key }];
    await assert.rejects(hydratePosts(rows, db), PostArchiveUnavailable);
    assert.equal(rows[0].post_url, "d1p1:" + key);
  }
});
