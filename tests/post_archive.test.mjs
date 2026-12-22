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

async function setup(t, count = 76) {
  const f = await fixture(count);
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
  const pack = ids => {
    const rows = ids.map(id => f.sqlite.prepare("SELECT * FROM posts WHERE id=?").get(id));
    const { archive_key: a, source_key: s } = rows[0];
    assert.ok(rows.every(r => r.archive_key === a && r.source_key === s));
    const p = rows.map(r => [r.id, r.external_post_id, r.title, r.original_title, r.post_url, r.summary,
      r.publisher, r.content_kind, r.evidence_level, r.created_at_raw, r.fetched_at, r.qualifies_by]);
    const data = JSON.stringify({ v: 2, a, s, p });
    const key = digest(data);
    target.prepare("INSERT INTO post_documents VALUES(?,?)").run(key, data);
    const update = f.sqlite.prepare("UPDATE posts SET title='',original_title=NULL,post_url=?,summary=NULL,publisher=NULL,content_kind=NULL,evidence_level=NULL,created_at_raw='',fetched_at='',qualifies_by='' WHERE id=?");
    for (const id of ids) update.run("d1p2:" + key, id);
    return key;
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
  return { ...f, archive, hidden, move, pack, reads, target };
}

test("overlapping FM searches retain exact clocks on lists, filters and saved posts", async t => {
  const f = await setup(t, 20);
  const first = "2026-11-01T01:02:03Z";
  const second = "2026-11-01T01:02:10Z";
  const board = "2026-11-01T01:02:29Z";
  f.sqlite.exec(`
    UPDATE posts SET archive_key='fmkorea-munich' WHERE id IN (1,3,4);
    UPDATE posts SET first_seen_s=unixepoch(first_seen_at),first_seen_at='',fetched_at='=' WHERE id=1;
    UPDATE posts SET fetched_at='${board}',last_seen_at='${board}' WHERE id=4;
    UPDATE archive_stats SET active_post_count =
      (SELECT count(*) FROM posts WHERE posts.archive_key = archive_stats.archive_key);
    INSERT INTO shared_favorites(post_id) VALUES(1),(3),(4);
  `);
  const saved = f.sqlite.prepare("SELECT post_url FROM posts WHERE id=?");
  const boardUrl = saved.get(4).post_url;
  const earlier = "https://www.fmkorea.com/index.php?document_srl=1&search_keyword=A";
  const later = "https://www.fmkorea.com/index.php?document_srl=1&search_keyword=B";
  const other = "https://www.fmkorea.com/index.php?document_srl=3&search_keyword=A";
  const urls = new Map([[1, later], [3, other], [4, boardUrl]]);
  const put = f.sqlite.prepare("INSERT INTO fm_search_pages VALUES(?,?,?,?)");
  put.run("fmkorea-best-bayern-search", first, JSON.stringify({1:first, 3:first, 4:first}),
    JSON.stringify({[first]: {1:earlier, 3:other, 4:earlier}}));
  put.run("fmkorea-best-munich-search", second, JSON.stringify({1:second, 4:second}),
    JSON.stringify({[second]: {1:later, 4:later}}));
  const check = posts => {
    const expected = new Map([[1, second], [3, first], [4, board]]);
    for (const post of posts) {
      assert.ok(!Object.hasOwn(post, "fm_observed_at"));
      if (expected.has(post.post_id)) {
        assert.equal(post.last_seen_at, expected.get(post.post_id));
        assert.equal(post.fetched_at, post.last_seen_at);
        assert.equal(post.post_url, urls.get(post.post_id));
        assert.ok(!Object.hasOwn(post, "links"));
        expected.delete(post.post_id);
      }
    }
    assert.equal(expected.size, 0);
  };
  for (const query of ["target=all", "target=fmkorea-munich", "target=fmkorea-munich&q=테스트", "target=all&subject=정보"]) {
    const page = await f.archive(query);
    assert.equal(page.status, 200);
    check(page.body.posts);
  }
  check((await favorites(f)).body.posts);
  f.sqlite.exec("DELETE FROM fm_search_pages");
  check((await favorites(f)).body.posts);
  assert.deepEqual(f.reads, []);
});

test("a clock-only FM refresh never reuses a link from an earlier observation", async t => {
  const f = await setup(t, 20);
  f.sqlite.exec("UPDATE posts SET archive_key='fmkorea-munich' WHERE id=1");
  const original = f.sqlite.prepare("SELECT post_url FROM posts WHERE id=1").get().post_url;
  const first = "2026-11-01T01:02:03Z";
  const second = "2026-11-01T01:03:04Z";
  f.sqlite.prepare("INSERT INTO fm_search_pages VALUES(?,?,?,?)").run("fmkorea-best-bayern-search",
    first, JSON.stringify({1:first}), JSON.stringify({[first]:{1:"https://example.org/old"}}));
  f.sqlite.prepare("UPDATE fm_search_pages SET observed_at=?,stamps=?").run(second, JSON.stringify({1:second}));
  f.sqlite.exec("INSERT INTO shared_favorites(post_id) VALUES(1)");
  for (const clear of [false, true]) {
    if (clear) f.sqlite.exec("DELETE FROM fm_search_pages");
    const [post] = (await favorites(f)).body.posts;
    assert.equal(post.last_seen_at, second);
    assert.equal(post.post_url, original);
  }
});

test("compact and legacy posts return identical lists, search results and favorites", async t => {
  const f = await setup(t);
  const base = "https://gall.dcinside.com/mgallery/board/view/?id=thesingularity&no=1&page=12";
  f.sqlite.prepare("UPDATE posts SET post_url=?,fetched_at=last_seen_at WHERE id=1").run(base);
  f.sqlite.exec("INSERT INTO shared_favorites(post_id) VALUES(1)");
  const queries = ["target=all", "target=dcinside-singularity", "target=all&q=테스트%201", "target=all&subject=정보"];
  const before = [];
  for (const query of queries) before.push((await f.archive(query)).body.posts);
  const saved = (await favorites(f)).body.posts;
  assert.equal(saved[0].post_url, base);
  f.sqlite.exec("UPDATE posts SET first_seen_s=unixepoch(first_seen_at),first_seen_at='',fetched_at='=',post_url='dc1:s:12' WHERE id=1");
  for (const [i, query] of queries.entries()) {
    const result = await f.archive(query);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.posts, before[i]);
    assert.ok(!JSON.stringify(result.body).includes("first_seen_s"));
  }
  assert.deepEqual((await favorites(f)).body.posts, saved);
  assert.deepEqual(f.reads, []);
  const rep = {external_post_id: "42", post_url: "dc1:a:1"};
  await hydratePosts([rep]);
  assert.equal(rep.post_url, "https://gall.dcinside.com/mgallery/board/view/?id=ai_utilize&no=42&page=1");
  for (const post of [{post_url: "dc1:s:1", external_post_id: "1&no=2"},
                      {post_url: "dc1:s:abc", external_post_id: "42"},
                      {first_seen_at: "", first_seen_s: 1.1}]) {
    await assert.rejects(hydratePosts([post]), PostArchiveUnavailable);
  }
});

test("mixed post clocks preserve latest, vote and comment order in either cursor direction", async t => {
  const f = await setup(t, 90);
  const times = ["2026-12-18T05:59:59Z", "2026-12-18T06:00:00Z", "2026-12-18T06:00:01Z"];
  const keys = [times[0], "U001797573600", "U001797573601"];
  const stamp = f.sqlite.prepare("UPDATE posts SET created_at=?,upvotes=9,comments=3 WHERE id=?");
  for (let id = 1; id <= 90; id++) stamp.run(keys[id % 3], id);
  const expected = Array.from({length:90}, (_, i) => i+1).sort((a,b) => (b%3) - (a%3) || b - a);
  for (const sort of ["created_at", "comments", "upvotes"]) {
    for (const target of ["all", "dcinside-singularity"]) {
      const query = `target=${target}&page_size=30&sort=${sort}&q=테스트`;
      const a = await f.archive(query);
      const b = await f.archive(query + "&cursor=" + a.body.pagination.next_cursor);
      const c = await f.archive(query + "&cursor=" + b.body.pagination.previous_cursor);
      assert.deepEqual(c.body.posts, a.body.posts);
      const posts = [...a.body.posts, ...b.body.posts];
      const ids = expected.filter(id => target === "all" || id%2).slice(0,60);
      assert.deepEqual(posts.map(row => row.post_id), ids);
      assert.deepEqual(posts.map(row => row.created_at), ids.map(id => times[id%3]));
    }
  }
  f.sqlite.exec("INSERT INTO shared_favorites(post_id) VALUES(1)");
  f.pack([1,3]);
  assert.equal((await favorites(f)).body.posts[0].created_at, times[1]);
  const example = {created_at: "U253402300799"};
  await hydratePosts([example]);
  assert.equal(example.created_at, "9999-12-31T23:59:59Z");
  for (const value of ["U001797573599", "U253402300800", "U00179757360x", "U1797573600"]) {
    await assert.rejects(hydratePosts([{created_at: value}]), PostArchiveUnavailable);
  }
});

test("pre-switch cursors keep the raw clock and reject malformed seek boundaries", async t => {
  const f = await setup(t, 90);
  for (const key of ["2026-12-18T05:59:59Z", "U001797573600"]) {
    f.sqlite.prepare("UPDATE posts SET created_at=?,upvotes=3,comments=4").run(key);
    for (const sort of ["created_at", "upvotes", "comments"]) {
      const query = `target=all&page_size=30&sort=${sort}&q=테스트`;
      const first = await f.archive(query);
      const wire = JSON.parse(Buffer.from(first.body.pagination.next_cursor, "base64url"));
      assert.equal(wire.version, 1);
      assert.equal(wire.key.at(-2), key);
      const follow = value => {
        const old = { ...wire, key: [...wire.key.slice(0, -2), value, wire.key.at(-1)] };
        return f.archive(query + "&cursor=" + Buffer.from(JSON.stringify(old)).toString("base64url"));
      };
      const expected = Array.from({ length: 30 }, (_, i) => 60 - i);
      const next = await follow(key);
      assert.deepEqual(next.body.posts.map(post => post.post_id), expected);
      if (key.endsWith("Z")) {
        assert.deepEqual((await follow(key.replace("Z", ".000Z"))).body.posts, next.body.posts);
      }
      for (const bad of ["U001797573599", "U253402300800", "2026-02-30T00:00:00Z", "garbage"]) {
        assert.equal((await follow(bad)).status, 400);
      }
    }
  }
});

test("v2 title search keeps literal LIKE, original titles, Korean, emoji, scores and favorites", async t => {
  const f = await setup(t);
  f.sqlite.exec("UPDATE posts SET title='한글 🏆 aB%_z\\c',original_title='À BC 東京' WHERE id=2");
  f.sqlite.exec("UPDATE posts SET title='한글 🏆 abXaz\\c',subject='외신' WHERE id=4");
  f.sqlite.exec("INSERT INTO shared_favorites(post_id) VALUES(2)");
  const favorite = (await favorites(f)).body;
  const filters = ["q=한글", "q=ab%25_Z%5Cc", "q=AB%25%5F", "q=BC", "q=東京", "q=À", "q=à",
    "q=🏆&subject=정보", "subject=정보", "q=🏆&min_comments=4", "q=없는제목", "page=3", "q=테스트%203"];
  const queries = filters.map(value => "target=all&" + value);
  const before = [];
  for (const query of queries) before.push(await f.archive(query));
  assert.deepEqual(before[1].body.posts.map(p => p.post_id), [2]);
  assert.deepEqual(before[6].body.posts, []);
  f.pack([2, 4, 6, 8, 10, 12]);
  f.move(3);
  for (const [index, query] of queries.entries()) {
    f.reads.length = 0;
    const after = await f.archive(query);
    assert.equal(after.status, 200);
    assert.deepEqual(after.body.posts, before[index].body.posts);
    assert.deepEqual(after.body.pagination, before[index].body.pagination);
    assert.ok(!JSON.stringify(after.body).includes("d1p"));
    if (index === 1) assert.deepEqual(f.reads, [1]);
  }
  assert.deepEqual((await favorites(f)).body.posts, favorite.posts);
  f.sqlite.exec("UPDATE posts SET status='hidden' WHERE id=2");
  assert.deepEqual((await f.archive("target=all&q=東京")).body.posts, []);
  assert.deepEqual((await favorites(f)).body.posts, []);
  assert.equal((await f.hidden("admin")).body.items[0].title, "한글 🏆 aB%_z\\c");
});

test("v2 sparse searches, fast jumps, reverse cursors and filled windows are identical to hot rows", async t => {
  const f = await setup(t, 1261);
  f.sqlite.exec("UPDATE posts SET title='드문 ABC' WHERE id IN (3,6,701,702)");
  const queries = ["target=all&view=list&q=드문", "target=all&view=list&q=드문&seek=3",
    "target=all&view=list&q=테스트&seek=5", "target=all&view=list&q=없음&seek=5",
    "target=all&view=list&q=드문&sort=upvotes&seek=2", "target=game-news&view=list&q=드문&seek=2"];
  const second = await f.archive(queries[1].replace("seek=3", "seek=2"));
  assert.ok(second.body.pagination.previous_cursor);
  queries.push(queries[0] + "&cursor=" + encodeURIComponent(second.body.pagination.previous_cursor));
  const expected = [];
  for (const query of queries) {
    const r = await f.archive(query);
    assert.equal(r.status, 200);
    expected.push(r.body);
  }
  for (let i = 1; i <= 1152; i += 32) {
    for (let k = 0; k < 2; k++) f.pack(Array.from({ length: 16 }, (_, n) => i + k + n * 2));
  }
  for (const [i, query] of queries.entries()) {
    const r = await f.archive(query);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.posts, expected[i].posts);
    assert.deepEqual(r.body.pagination, expected[i].pagination);
  }
  assert.ok(f.reads.every(n => n < 40));
});

test("one sparse jump reuses a verified pack but rechecks each post and each new request", async t => {
  const f = await setup(t, 1261);
  f.sqlite.exec("UPDATE posts SET title='특별한 제목' WHERE id IN (1,601,1201)");
  const key = f.pack([1, 601, 1201]);
  const query = "target=all&view=list&q=특별한&seek=3";
  const page = await f.archive(query);
  assert.equal(page.status, 200);
  assert.deepEqual(page.body.posts.map(row => row.post_id), [1]);
  assert.deepEqual(f.reads, [1]);
  f.sqlite.exec("UPDATE posts SET external_post_id='unexpected' WHERE id=1");
  const broken = await f.archive(query);
  assert.equal(broken.status, 503);
  assert.equal(broken.headers.get("cache-control"), "no-store");
  assert.deepEqual(f.reads, [1, 1]);
  f.sqlite.exec("UPDATE posts SET status='hidden' WHERE id=1");
  assert.deepEqual((await f.archive(query)).body.posts, []);
  f.target.prepare("DELETE FROM post_documents WHERE digest=?").run(key);
  assert.equal((await f.archive(query)).status, 503);
  assert.deepEqual(f.reads, [1, 1, 1, 1]);
});

test("oversized groups are rechecked without occupying the request's small pack cache", async t => {
  const f = await setup(t, 650);
  f.sqlite.exec("UPDATE posts SET summary=printf('%05000d', 1) WHERE id=1");
  f.pack([1, 601]);
  const page = await f.archive("target=all&view=list&q=없음&seek=2");
  assert.equal(page.status, 200);
  assert.deepEqual(f.reads, [1, 1]);
});

test("v2 missing unrelated data never yields false empty or leaks a mixed block", async t => {
  const f = await setup(t);
  const key = f.pack([1, 3, 5]);
  f.sqlite.exec("UPDATE posts SET status='hidden' WHERE id=5");
  assert.deepEqual((await f.archive("target=all&q=테스트%205%20—")).body.posts, []);
  f.reads.length = 0;
  f.target.prepare("DELETE FROM post_documents WHERE digest=?").run(key);
  for (const ok of ["target=all", "target=all&q=없음&subject=다른말머리", "target=game-news&q=없음"]) {
    assert.equal((await f.archive(ok)).status, 200);
  }
  assert.deepEqual(f.reads, []);
  for (const fail of ["target=all&q=없음", "target=all&q=테스트%201%20", "target=all&page=3"]) {
    const response = await f.archive(fail);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
});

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
