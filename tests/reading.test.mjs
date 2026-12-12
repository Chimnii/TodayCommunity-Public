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
  h.observe(dc, [post(5, 21)]);
  bindReadingPreferences({ querySelector }, store);
  const toggle = querySelector("#reading-enabled");
  assert.equal(toggle.checked, true);
  querySelector("#reading-clear").click();
  h.sync("tc-reading-open-v1");
  h.sync("tc-reading-fronts-v1");
  assert.equal(h.status(dc, post(5, 21)), "");
  assert.equal(h.status(dc, post(6, 22)), "");
  h.open(6);
  toggle.checked = false;
  toggle.change();
  h.sync("tc-reading-off-v1");
  h.open(7);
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
