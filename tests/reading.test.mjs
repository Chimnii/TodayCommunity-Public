import assert from "node:assert/strict";
import test from "node:test";
import { readingHistory, introPreference, bindReadingPreferences } from "../dashboard/reading.js";

function fixtureStore() {
  const values = new Map();
  return { values, getItem: key => values.get(key) || null,
    setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
}
const dc = "dcinside-singularity";
const ai = "ai-practice";
const post = (id, day, archive = dc) => ({ post_id: id, archive_key: archive,
  title: "PRIVATE TITLE", post_url: "https://private.invalid/article", external_post_id: "PRIVATE",
  created_at: `2026-11-${day}T00:00:00Z`, first_seen_at: `2026-11-${day}T01:00:00Z` });

test("only a later visit marks new arrivals, including out-of-order inserts and new backfills", () => {
  const store = fixtureStore();
  const initial = [post(10, 23), post(8, 21), post(6, 20)];
  const visit = readingHistory(store);
  visit.observe(dc, initial);
  assert.deepEqual(initial.map(p => visit.status(dc, p)), ["", "", ""]);
  const next = readingHistory(store);
  const middle = post(11, 22);
  const backfill = { ...post(12, 10), first_seen_at: "2026-11-24T03:00:00Z" };
  const old = post(9, 18);
  const newlySeen = [post(13, 24), post(10, 23), middle, old, backfill];
  next.observe(dc, newlySeen);
  assert.deepEqual(newlySeen.map(p => next.status(dc, p)), ["new", "", "new", "", "new"]);
  next.observe(dc, newlySeen);
  assert.equal(next.status(dc, middle), "new");
  next.open(middle.post_id);
  assert.equal(next.status(dc, middle), "opened");
  assert.equal(next.status("favorites", middle), "opened");
  assert.equal(next.status("all", middle), "opened");
  assert.equal(next.status("favorites", backfill), "");
  const reopened = readingHistory(store);
  assert.deepEqual(newlySeen.map(p => reopened.status(dc, p)), ["", "", "opened", "", ""]);
  assert.doesNotMatch([...store.values.values()].join(""), /PRIVATE|https:|private\.invalid/u);
});

test("an insertion outside the newest page is not new on the first added-order visit", () => {
  const store = fixtureStore();
  const newest = post(10, 23);
  const earlier = { ...post(14, 10), first_seen_at: newest.first_seen_at };
  const later = { ...post(15, 11), first_seen_at: post(9, 16).first_seen_at };
  const heads = [earlier, post(26, 24, ai), null, post("30", 24)];
  const visit = readingHistory(store);
  visit.observe(dc, [newest], [], "created_at", heads);
  visit.observe("all", [newest], [], "created_at", heads);
  assert.equal(visit.status(dc, earlier), "");
  const next = readingHistory(store);
  assert.equal(next.status(dc, earlier), "");
  assert.equal(next.status("all", earlier), "");
  assert.equal(next.status(dc, later), "new");
  assert.equal(next.status("all", later), "new");
  assert.equal(next.status("all", post(30, 24, ai)), "");
  next.observe(dc, [newest], [], "created_at", [post(11, 22)]);
  assert.equal(readingHistory(store).status(dc, earlier), "");
  next.observe(dc, [later, earlier], [], "added");
  assert.equal(next.status(dc, later), "new");
  assert.equal(readingHistory(store).status(dc, later), "");
  assert.doesNotMatch([...store.values.values()].join(""), /PRIVATE|https:|private\.invalid/u);
});

test("an older tab cannot roll back a newer listing and all-tab subgroups are independent", () => {
  const store = fixtureStore();
  const oldTab = readingHistory(store);
  oldTab.observe("all", [post(8, 14), post(3, 11, ai)]);
  const newerTab = readingHistory(store);
  newerTab.observe("all", [post(12, 17)]);
  oldTab.observe("all", [post(10, 16)]);
  const third = readingHistory(store);
  assert.equal(third.status("all", post(12, 17)), "");
  assert.equal(third.status("all", post(13, 18)), "new");
  assert.equal(third.status("all", post(5, 14, ai)), "new");
  assert.equal(third.status(dc, post(13, 18)), "");
  assert.equal(third.status(ai, post(5, 14, ai)), "");
  assert.equal(third.status(dc, post(-1, 22)), "");
});

test("AI first publication wins over an old source date, and raw input cannot expand stored fields", () => {
  const store = fixtureStore();
  const first = { ...post(100, 16, ai), first_published_at: "2026-11-22T03:44:00Z" };
  const second = { ...post(102, 11, ai), first_published_at: "2026-11-23T03:44:00Z" };
  readingHistory(store).observe(ai, [first]);
  const revisit = readingHistory(store);
  assert.equal(revisit.status(ai, second), "new");
  revisit.observe("favorites", [second]);
  revisit.observe("all", [post(440, 22, "not-public")]);
  revisit.open("100");
  revisit.open(0);
  assert.equal(readingHistory(store).status(ai, second), "new");
  assert.doesNotMatch([...store.values.values()].join(""), /PRIVATE|not-public|favorites/u);
});

test("tab growth is a net increase since that board's own front, never a heartbeat or a cached regression", () => {
  const store = fixtureStore();
  const row = (n, v, key = dc) => ({ archive_key: key, active_post_count: n, stats_version: v,
    display_name: "PRIVATE", updated_at: "PRIVATE" });
  const first = readingHistory(store);
  first.observe(dc, [post(10, 15)], [row(100, 1), row(15, 3, ai)]);
  const current = readingHistory(store);
  assert.equal(current.grew(row(16, 4, ai)), false);
  assert.equal(current.grew(row(100, 12)), false);
  assert.equal(current.grew(row(102, 0)), false);
  assert.equal(current.grew(row(99, 7)), false);
  assert.equal(current.grew(row(101, 5)), true);
  assert.equal(current.grew(row(102, 9, "favorites")), false);
  assert.equal(current.grew(row("101", 6)), false);
  current.observe("all", [post(11, 16)], [row(101, 5)]);
  assert.equal(current.grew(row(101, 5)), true);
  first.observe(dc, [post(11, 16)], [row(101, 5)]);
  current.sync("tc-reading-counts-v1");
  assert.equal(current.grew(row(101, 5)), false);
  current.observe(dc, [post(10, 15)], [row(95, 3)]);
  assert.equal(readingHistory(store).grew(row(101, 6)), false);
  current.observe(dc, [post(12, 17)], [row(102, 7)]);
  current.sync(null);
  assert.equal(current.status(dc, post(12, 17)), "new");
  assert.doesNotMatch([...store.values.values()].join(""), /PRIVATE|favorites/u);
});

test("a late arrival off the first page suggests added order without an extra saved record", () => {
  const store = fixtureStore();
  const row = (n, v, key = dc) => ({ archive_key: key, active_post_count: n, stats_version: v });
  readingHistory(store).observe(dc, [post(10, 16)], [row(90, 5)]);
  const h = readingHistory(store);
  const before = [...store.values.keys()];
  h.observe(dc, [post(10, 16)], [row(91, 6)]);
  assert.equal(h.moreArrivals(row(91, 6)), true);
  assert.equal(h.moreArrivals(row(90, 5)), false);
  assert.equal(h.moreArrivals(row(91, 6, ai)), false);
  assert.equal(h.moreArrivals(undefined), false);
  // Re-rendering a newer first page, reading a different board and going
  // back to a cached result should not erase this visit's hint.
  h.observe(dc, [post(12, 17), post(10, 16)], [row(92, 7)]);
  h.observe("all", [post(11, 13)], [row(92, 7)]);
  h.observe(dc, [post(10, 16)], [row(90, 5)], "added");
  assert.equal(h.moreArrivals(row(92, 7)), true);
  assert.deepEqual([...store.values.keys()], before);
  h.observe(dc, [post(12, 17), post(11, 13)], [row(92, 7)], "added");
  assert.equal(h.moreArrivals(row(92, 7)), false);
  h.observe(dc, [post(12, 17), post(10, 16)], [row(92, 7)]);
  assert.equal(h.moreArrivals(row(92, 7)), false);
});

test("opened links are still visible and a larger page can explain all net growth", () => {
  const store = fixtureStore();
  const row = (n, v) => ({ archive_key: dc, active_post_count: n, stats_version: v });
  const h = readingHistory(store);
  h.observe(dc, [post(13, 17)], [row(20, 1)]);
  assert.equal(h.moreArrivals(row(20, 1)), false);
  h.open(15);
  h.observe(dc, [post(15, 18), post(14, 16)], [row(22, 2)]);
  assert.equal(h.moreArrivals(row(22, 2)), false);
  h.observe(dc, [post(18, 19), post(17, 18)], [row(25, 3)]);
  assert.equal(h.moreArrivals(row(25, 3)), true);
  h.observe(dc, [post(18, 19), post(17, 18), post(16, 15)], [row(25, 3)]);
  assert.equal(h.moreArrivals(row(25, 3)), false);
  h.observe(dc, [post(18, 19)], [row(26, 4)]);
  assert.equal(h.moreArrivals(row(26, 4)), true);
  store.removeItem("tc-reading-counts-v1");
  h.sync("tc-reading-counts-v1");
  assert.equal(h.moreArrivals(row(26, 4)), false);
  h.observe(dc, [post(18, 19)], [row(26, 4)]);
  assert.equal(h.moreArrivals(row(26, 4)), false);
  h.observe(dc, [post(18, 19)], [row(27, 5)]);
  store.setItem("tc-reading-off-v1", "true");
  h.sync("tc-reading-off-v1");
  assert.equal(h.moreArrivals(row(27, 5)), false);
});

test("storage denial, malformed preferences and bounded open history degrade locally", () => {
  const denied = { getItem() { throw new Error("disabled"); }, setItem() { throw new Error("disabled"); } };
  const memory = readingHistory(denied);
  memory.open(2);
  memory.observe(dc, [post(2, 13)]);
  assert.equal(memory.status(dc, post(2, 13)), "opened");
  const store = fixtureStore();
  store.setItem("tc-reading-fronts-v1", "invalid json");
  store.setItem("tc-reading-open-v1", '{"corrupted":true}');
  const h = readingHistory(store);
  for (let id = 1; id <= 1205; id++) h.open(id);
  const other = readingHistory(store);
  assert.equal(other.status(dc, post(5, 22)), "");
  assert.equal(other.status(dc, post(6, 22)), "opened");
  assert.equal(other.status(dc, post(1205, 22)), "opened");
  assert.equal(JSON.parse(store.getItem("tc-reading-open-v1")).length, 1200);
  other.open(1400);
  h.sync("tc-reading-open-v1");
  assert.equal(h.status(dc, post(1400, 22)), "opened");
});

test("clearing or disabling history works across tabs without losing compact header preference", () => {
  const store = fixtureStore();
  const nodes = new Map();
  function querySelector(key) {
    if (!nodes.has(key)) nodes.set(key, { disabled: true, addEventListener(name, handler) { this[name] = handler; } });
    return nodes.get(key);
  }
  assert.equal(introPreference(store), false);
  introPreference(store, true);
  const h = readingHistory(store);
  h.open(5);
  h.observe(dc, [post(5, 21)], [{ archive_key: dc, active_post_count: 3, stats_version: 5 }]);
  assert.ok(store.getItem("tc-reading-counts-v1"));
  bindReadingPreferences({ querySelector }, store);
  const toggle = querySelector("#reading-enabled");
  assert.equal(toggle.checked, true);
  querySelector("#reading-clear").click();
  assert.equal(store.getItem("tc-reading-counts-v1"), null);
  h.sync("tc-reading-open-v1");
  h.sync("tc-reading-fronts-v1");
  assert.equal(h.status(dc, post(5, 21)), "");
  assert.equal(h.status(dc, post(6, 22)), "");
  h.open(6);
  toggle.checked = false;
  toggle.change();
  h.sync("tc-reading-off-v1");
  h.open(7);
  h.observe(dc, [post(7, 22)], [{ archive_key: dc, active_post_count: 4, stats_version: 6 }]);
  assert.equal(store.getItem("tc-reading-counts-v1"), null);
  assert.equal(h.status(dc, post(6, 22)), "");
  assert.equal(h.status(dc, post(7, 22)), "");
  assert.equal(introPreference(store), true);
  assert.equal(store.getItem("tc-reading-open-v1"), null);
  toggle.checked = true;
  toggle.change();
  h.sync("tc-reading-off-v1");
  h.open(7);
  assert.equal(h.status(dc, post(7, 22)), "opened");
});
