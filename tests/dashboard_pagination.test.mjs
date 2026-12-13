import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { publicPageState } from "../functions/_public-page.js";
import { dashboardAppSource as appWithoutInitialization } from "./dashboard_app_source.mjs";

const appUrl = new URL("../dashboard/app.js", import.meta.url);

test("a board switch from below the tabs reveals the heading exactly once and keeps tab focus", () => {
  for (const [top, expected] of [[141, []], [41, []], [33, ["start"]], [-462, ["start"]]]) {
    const scrolled = [];
    const focused = [];
    const nodes = {
      "#archive-title": {
        getBoundingClientRect: () => ({ top }),
        scrollIntoView: options => scrolled.push(options.block),
      },
      "#archive-tabs": {
        parentElement: { getBoundingClientRect: () => ({ bottom: 41 }) },
        querySelector: () => ({ focus: options => focused.push(options.preventScroll) }),
      },
    };
    const env = { document: { querySelector: selector => nodes[selector] || {} } };
    vm.runInNewContext(appWithoutInitialization +
      "\nstate.focusArchiveTabAfterLoad = true; restoreArchiveTabFocus(); restoreArchiveTabFocus();", env);
    assert.deepEqual(scrolled, expected);
    assert.deepEqual(focused, [true]);
  }
});

test("dashboard applies link exclusions before the first all-page query without forwarding them to analytics", async () => {
  for (const [auth, included, status, expected] of [
    ["authenticated", true, 200, "game-news"], ["authenticated", false, 200, "ai-practice"],
    ["authenticated", false, 401, null], ["guest", true, 200, null], ["admin", true, 200, null],
  ]) {
    const requests = [];
    let analytics;
    const sandbox = {
      document: { querySelector: () => ({}) }, URLSearchParams,
      window: { tcAnalytics: { setSession: value => { analytics = value; } } },
      async fetch(url, init) {
        requests.push([url, init]);
        const session = url === "/api/game-news/session";
        const payload = session
          ? { authentication: auth, ...(included ? { excluded_archive_keys: ["game-news"] } : {}) }
          : { excluded_archive_keys: ["ai-practice"] };
        return { ok: session || status === 200, status, json: async () => payload };
      },
    };
    vm.runInNewContext(`${appWithoutInitialization}
      hydrateStateFromUrl = () => { state.target = ALL_TARGET; };
      applyContentKindMode = writeStateToControls = setFiltersExpanded =
        syncTopicPanelForViewport = bindEvents = initializeGuestBanner = () => {};
      loadArchive = () => { globalThis.first = buildApiUrl(); };
      globalThis.app = { initialize, state };
    `, sandbox);
    await sandbox.app.initialize();
    assert.equal(requests[0][1].headers["X-TodayCommunity-Archive-Filters"], "1");
    assert.equal(requests.length, included ? 1 : 2);
    if (!included) assert.equal(requests[1][0], "/api/auth/archive-filters");
    assert.equal(new URL(sandbox.first, "https://example.com").searchParams.get("exclude_archive"), expected);
    assert.equal(sandbox.app.state.feedbackSession.authentication, status === 401 ? "guest" : auth);
    assert.ok(!("excluded_archive_keys" in analytics));
  }
});

const context = {
  document: {
    querySelector() {
      return {};
    },
  },
};

vm.runInNewContext(
  `${appWithoutInitialization}\nglobalThis.__dashboardPaginationFunctions = {\n  getPageSequence: typeof getPageSequence === "function" ? getPageSequence : undefined,\n  parsePageJump: typeof parsePageJump === "function" ? parsePageJump : undefined,\n  normalizeSignedInteger: typeof normalizeSignedInteger === "function" ? normalizeSignedInteger : undefined,\n  createSubjectPreview: typeof createSubjectPreview === "function" ? createSubjectPreview : undefined,\n  splitSubjectGraphemes: typeof splitSubjectGraphemes === "function" ? splitSubjectGraphemes : undefined,\n  getArticleSourceLabel: typeof getArticleSourceLabel === "function" ? getArticleSourceLabel : undefined,\n  getArticleSubjectLabel: typeof getArticleSubjectLabel === "function" ? getArticleSubjectLabel : undefined,\n  normalizePagination: typeof normalizePagination === "function" ? normalizePagination : undefined,\n};`,
  context,
  { filename: appUrl.pathname }
);

const {
  getPageSequence,
  parsePageJump,
  normalizeSignedInteger,
  createSubjectPreview,
  splitSubjectGraphemes,
  getArticleSourceLabel,
  getArticleSubjectLabel,
  normalizePagination,
} =
  context.__dashboardPaginationFunctions;

function pageSequence(currentPage, totalPages) {
  return Array.from(getPageSequence(currentPage, totalPages));
}

test("loads the dashboard's pagination helpers without running initialize", () => {
  assert.equal(typeof getPageSequence, "function");
  assert.equal(typeof parsePageJump, "function");
  assert.equal(typeof normalizeSignedInteger, "function");
  assert.equal(typeof normalizePagination, "function");
});

function archiveRequestHarness({ storage, fetchImpl, bootstrap, now = () => 1000 } = {}) {
  const calls = [];
  const urls = [];
  const events = [];
  const successfulResponse = {
    ok: true,
    json: async () => ({ target: "dcinside-singularity", posts: [], pagination: { page: 1 } }),
  };
  const runtime = vm.createContext({
    document: { querySelector(selector) {
      if (selector === "#archive-bootstrap") return bootstrap === undefined
        ? null : { textContent: typeof bootstrap === "string" ? bootstrap : JSON.stringify(bootstrap) };
      return {
        setCustomValidity(value) { events.push({ type: "validity", value }); },
        reportValidity() { events.push({ type: "report-validity" }); },
        setAttribute(name, value) { events.push({ type: "attribute", name, value }); },
      };
    } },
    window: { clearTimeout() {} },
    localStorage: storage,
    TextEncoder,
    URLSearchParams,
    AbortController,
    Date: class extends Date { static now() { return now(); } },
    events,
    fetch(url, options) {
      calls.push(options);
      urls.push(url);
      return fetchImpl ? fetchImpl(url, options) : Promise.resolve(successfulResponse);
    },
  });
  vm.runInContext(`${appWithoutInitialization}\n
    renderLoadingState = () => events.push({type: 'loading'});
    render = () => events.push({type: 'render', source: state.dataSource});
    setFiltersExpanded = () => {};
    withArchiveCatalog = value => value;
    syncStateToUrl = () => {};
    writeStateToControls = () => {};
    renderArchiveTabs = () => {};
    globalThis.archiveReview = {state, loadArchive, selectArchive, resetFilters, markArchiveChanged, archiveCacheBypassActive,
      normalizeContentState, buildApiUrl};
  `, runtime);
  return { ...runtime.archiveReview, calls, urls, events, successfulResponse };
}

test("explicit deep page requests allow shared metadata and continuation keeps its cursor on the all tab", async () => {
  const harness = archiveRequestHarness({ fetchImpl: async () => ({
    ok: true,
    json: async () => ({ target: "all", posts: [], pagination: { page: 500 } }),
  }) });
  Object.assign(harness.state, { target: "all", page: 500, rankJump: true });
  await harness.loadArchive();
  assert.equal(new URL(harness.urls[0], "https://fixture.invalid").searchParams.get("jump"), "1");
  assert.equal(harness.calls[0].cache, "default");
  Object.assign(harness.state, { cursor: "continuation", page: 501, rankJump: false });
  harness.normalizeContentState();
  const url = new URL(harness.buildApiUrl(), "https://fixture.invalid");
  assert.equal(url.searchParams.get("cursor"), "continuation");
  assert.equal(url.searchParams.has("jump"), false);
});

test("last-page navigation resolves the live end and saves a durable numbered URL", async () => {
  const harness = archiveRequestHarness({ fetchImpl: async () => ({
    ok: true,
    json: async () => ({ target: "all", posts: [], pagination: { page: 1702, rank_jump: true } }),
  }) });
  Object.assign(harness.state, { target: "all", page: Number.MAX_SAFE_INTEGER });
  await harness.loadArchive();
  assert.equal(harness.calls[0].cache, "default");
  assert.equal(harness.calls[0].headers["x-tc-refresh"], undefined);
  assert.equal(harness.state.page, 1702);
  const url = new URL(harness.buildApiUrl(), "https://fixture.invalid");
  assert.equal(url.searchParams.get("page"), "1702");
  assert.equal(url.searchParams.get("jump"), "1");
});

function publicBootstrap(overrides = {}) {
  return {
    version: 1,
    api_url: "/api/archive?target=dcinside-singularity&page=1&page_size=30&min_upvotes=0&min_comments=0&sort=created_at&view=list",
    expires_at: 10_000,
    payload: { target: "dcinside-singularity", posts: [{ title: "server-rendered post" }], pagination: { page: 1 } },
    ...overrides,
  };
}

test("fresh matching public bootstrap renders once without an empty loading state or duplicate API request", async () => {
  const h = archiveRequestHarness({ bootstrap: publicBootstrap() });
  await h.loadArchive();
  assert.equal(h.calls.length, 0);
  assert.equal(h.state.archive.posts[0].title, "server-rendered post");
  assert.deepEqual(h.events.map(event => event.type), ["validity", "render"]);
  await h.loadArchive();
  assert.equal(h.calls.length, 1, "subsequent explicit reloads must use the normal API cache");
});

test("an invalid document target stays unavailable instead of loading the default API archive", async () => {
  for (const target of ["", " game-news ", "dcinside-zeus-pride"]) {
    const h = archiveRequestHarness();
    h.state.target = target;
    await h.loadArchive();
    assert.equal(h.calls.length, 0);
    assert.equal(h.state.dataSource, "unavailable");
    assert.equal(h.state.target, target);
  }
});

test("AI hydration reuses only first-publication bootstrap and selects the same default after tab/reset actions", async () => {
  const apiUrl = "/api/archive?target=ai-practice&page=1&page_size=30&min_upvotes=0&min_comments=0&sort=first_published_at&view=list";
  for (const old of [false, true]) {
    const bootstrap = publicBootstrap({ api_url: old ? apiUrl.replace("first_published_at", "created_at") : apiUrl,
      payload: { target: "ai-practice", posts: [{ title: "AI result" }], pagination: { page: 1 } } });
    const h = archiveRequestHarness({ bootstrap });
    Object.assign(h.state, { target: "ai-practice", sortBy: "first_published_at" });
    await h.loadArchive();
    assert.equal(h.calls.length, old ? 1 : 0);
    if (old) assert.equal(h.urls[0], apiUrl);
  }
  const h = archiveRequestHarness({ fetchImpl: async url => ({ ok: true,
    json: async () => ({ target: new URL(url, "https://example.com").searchParams.get("target"), posts: [], pagination: { page: 1 } }),
  }) });
  await h.selectArchive("ai-practice");
  assert.equal(new URL(h.urls.at(-1), "https://example.com").searchParams.get("sort"), "first_published_at");
  Object.assign(h.state, { page: 4, cursor: "old", sortBy: "comments", search: "old" });
  h.resetFilters();
  assert.equal(new URL(h.urls.at(-1), "https://example.com").searchParams.get("sort"), "first_published_at");
  assert.equal(h.state.page, 1);
  assert.equal(h.state.cursor, "");
  await h.selectArchive("game-news");
  assert.equal(new URL(h.urls.at(-1), "https://example.com").searchParams.get("sort"), "created_at");
});

test("malformed, mismatched and visibility-invalidated bootstrap always uses the live API without preserving wrong rows", async () => {
  for (const options of [
    { bootstrap: publicBootstrap({ expires_at: "10000" }) },
    { bootstrap: "not JSON" },
    { bootstrap: publicBootstrap({ version: 2 }) },
    { bootstrap: publicBootstrap({ api_url: "/api/archive?target=game-news" }) },
    { bootstrap: publicBootstrap({ payload: { target: "game-news", posts: [] } }) },
    { bootstrap: publicBootstrap(), storage: { getItem: () => "2000" } },
  ]) {
    const h = archiveRequestHarness(options);
    await h.loadArchive();
    assert.equal(h.calls.length, 1);
    assert.ok(h.events.some(event => event.type === "loading"));
  }
});

test("manual refresh rechecks just the visible list and does not start concurrent reads", async () => {
  let finish;
  const h = archiveRequestHarness({ bootstrap: publicBootstrap(),
    fetchImpl: () => new Promise(resolve => { finish = resolve; }) });
  await h.loadArchive();
  const pending = h.loadArchive({ refresh: true });
  await h.loadArchive({ refresh: true });
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].headers["x-tc-refresh"], "1");
  assert.equal(h.calls[0].cache, "no-store");
  assert.equal(h.state.dataSource, "refreshing");
  assert.equal(h.state.archive.posts[0].title, "server-rendered post");
  assert.equal(h.events.filter(e => e.type === "render").length, 1);
  assert.ok(!h.events.some(e => e.type === "loading"));
  finish({ ok: true, json: async () => ({ target: h.state.target, posts: [{title: "new post"}] }) });
  assert.equal(await pending, true);
  assert.equal(h.state.archive.posts[0].title, "new post");
  assert.equal(h.archiveCacheBypassActive(), false);
  Object.assign(h.state, { target: "favorites" });
  await h.loadArchive({ refresh: true });
  assert.equal(h.calls.length, 1);
});

test("manual refresh keeps exact filters and cursor, and offline fallback respects visibility changes", async () => {
  const h = archiveRequestHarness({ fetchImpl: async () => ({ ok: true, json: async () =>
    ({ target: "dcinside-singularity", pagination: { page: 3 }, posts: [] }) }) });
  Object.assign(h.state, { page: 3, cursor: "bounded", search: "테스트", minComments: 2 });
  await h.loadArchive();
  await h.loadArchive({ refresh: true });
  assert.equal(h.urls.length, 2);
  assert.equal(h.urls[1], h.urls[0]);
  assert.ok(h.urls[1].includes("cursor=bounded"));
  assert.equal(h.calls[1].cache, "no-store");
  for (const invalidate of [false, true]) {
    const app = archiveRequestHarness({ bootstrap: publicBootstrap(), fetchImpl: async () => { throw new Error("offline"); } });
    await app.loadArchive();
    if (invalidate) app.markArchiveChanged();
    assert.notEqual(await app.loadArchive({ refresh: true }), true);
    assert.equal(app.state.dataSource, invalidate ? "unavailable" : "stale");
    assert.equal(app.state.archive.posts.length, invalidate ? 0 : 1);
  }
});

test("delayed hydration keeps the initial list while revalidating expired data and replaces it on success", async () => {
  let resolveFetch;
  const h = archiveRequestHarness({ bootstrap: publicBootstrap(), now: () => 20_000,
    fetchImpl: () => new Promise(resolve => { resolveFetch = resolve; }) });
  const pending = h.loadArchive();
  assert.equal(h.calls.length, 1, "expired data must still be fetched");
  assert.equal(h.calls[0].cache, "default", "normal API cache policy is unchanged");
  assert.equal(h.state.dataSource, "refreshing");
  assert.equal(h.state.archive.posts[0].title, "server-rendered post");
  assert.ok(!h.events.some(event => event.type === "loading"), "do not empty the list");
  resolveFetch({ ok: true, json: async () => ({ target: "dcinside-singularity", posts: [{title: "updated post"}] }) });
  await pending;
  assert.equal(h.state.dataSource, "live");
  assert.equal(h.state.archive.posts[0].title, "updated post");
});

test("failed delayed hydration retains a clearly stale snapshot, and retry revalidates then recovers", async () => {
  let failed = true;
  const h = archiveRequestHarness({ bootstrap: publicBootstrap({ expires_at: 0 }),
    fetchImpl: async () => {
      if (failed) throw new Error("offline");
      return {ok: true, json: async () => ({target: "dcinside-singularity", posts: []})};
    } });
  await h.loadArchive();
  assert.equal(h.state.dataSource, "stale");
  assert.equal(h.state.archive.posts[0].title, "server-rendered post");
  failed = false;
  await h.loadArchive();
  assert.equal(h.calls.length, 2, "retry must not treat displayed snapshot as a fresh cache hit");
  assert.ok(!h.events.some(event => event.type === "loading"));
  assert.equal(h.state.dataSource, "live");
  assert.equal(h.state.archive.posts.length, 0, "a valid new empty result replaces old posts");
});

test("stale snapshot cannot survive navigation, input errors, or visibility invalidation", async () => {
  for (const change of [h => { h.state.target = "dcinside-agent-stack"; },
    h => { h.state.search = "different query"; }, h => { h.state.page = 2; }, h => h.markArchiveChanged()]) {
    const h = archiveRequestHarness({ bootstrap: publicBootstrap({ expires_at: 0 }),
      fetchImpl: async () => { throw new Error("offline"); } });
    await h.loadArchive();
    assert.equal(h.state.dataSource, "stale");
    change(h);
    await h.loadArchive();
    assert.equal(h.state.dataSource, "unavailable");
    assert.equal(h.state.archive.posts.length, 0);
  }
  const h = archiveRequestHarness({ bootstrap: publicBootstrap({ expires_at: 0 }),
    fetchImpl: async () => ({ok: false, status: 400, json: async () => ({error: "invalid query"})}) });
  await h.loadArchive();
  assert.equal(h.state.dataSource, "unavailable");
});

test("a cancelled stale revalidation cannot overwrite a newly selected tab", async () => {
  let rejectOld;
  const h = archiveRequestHarness({ bootstrap: publicBootstrap({ expires_at: 0 }),
    fetchImpl: url => url.includes("dcinside-singularity")
      ? new Promise((_resolve, reject) => { rejectOld = reject; })
      : Promise.resolve({ok: true, json: async () => ({target: "dcinside-agent-stack", posts: [{title: "AI result"}]})}) });
  const oldRequest = h.loadArchive();
  h.state.target = "dcinside-agent-stack";
  await h.loadArchive();
  rejectOld(new Error("offline"));
  await oldRequest;
  assert.equal(h.state.dataSource, "live");
  assert.equal(h.state.archive.posts[0].title, "AI result");
});

test("filters, later pages and authenticated all exclusions cannot reuse the public first-page bootstrap", async () => {
  for (const change of [
    { search: "query" }, { subject: "AI" }, { page: 2 }, { pageSize: 50 },
    { minComments: 1 }, { minUpvotes: 1 }, { sortBy: "comments" },
  ]) {
    const h = archiveRequestHarness({ bootstrap: publicBootstrap() });
    Object.assign(h.state, change);
    await h.loadArchive();
    assert.equal(h.calls.length, 1, JSON.stringify(change));
  }
  const h = archiveRequestHarness({ bootstrap: publicBootstrap({
    api_url: publicBootstrap().api_url.replace("dcinside-singularity", "all"),
    payload: { target: "all", posts: [], pagination: { page: 1 } },
  }) });
  Object.assign(h.state, { target: "all", archiveFilterLoaded: true,
    feedbackSession: { authentication: "authenticated" }, excludedArchiveKeys: new Set(["game-news"]) });
  await h.loadArchive();
  assert.equal(h.calls.length, 1);
  assert.match(h.urls[0], /exclude_archive=game-news/);
});

function metadataHarness(href = "https://todaycommunity.chiment.kr/") {
  const nodes = new Map();
  const document = { body: { dataset: {} }, querySelector(selector) {
    if (!nodes.has(selector)) nodes.set(selector, { setAttribute(key, value) { this[key] = value; } });
    return nodes.get(selector);
  } };
  const window = { location: { href }, history: {
    replaceState(_state, _title, url) { window.location.href = String(url); },
    pushState(_state, _title, url) { window.location.href = String(url); },
  } };
  const runtime = vm.createContext({ document, window, URL });
  vm.runInContext(`${appWithoutInitialization}
    globalThis.metadataReview = { state, hydrateStateFromUrl, syncStateToUrl, normalizeContentState, updatePageMetadata, buildArchiveHref, headings: ARCHIVE_HEADINGS };
  `, runtime);
  return { ...runtime.metadataReview, document, window,
    content: selector => nodes.get(selector)?.content,
    canonical: () => nodes.get('link[rel="canonical"]')?.href };
}

test("public tab navigation and back navigation keep canonical, title and sharing metadata aligned", () => {
  const h = metadataHarness();
  h.hydrateStateFromUrl();
  assert.equal(h.document.title, "특갤 인기글 모음 | 오늘의 커뮤니티");
  assert.equal(h.canonical(), "https://todaycommunity.chiment.kr/");
  for (const [target, path] of [
    ["dcinside-singularity", "/"], ["dcinside-agent-stack", "/agent-stack"],
    ["fmkorea-munich", "/munich"], ["game-news", "/game-news"],
    ["ai-practice", "/ai-practice"], ["all", "/all"],
  ]) {
    h.state.target = target;
    h.normalizeContentState();
    h.syncStateToUrl({ replace: false });
    assert.equal(h.document.title, `${h.headings[target]} | 오늘의 커뮤니티`);
    const serverPage = publicPageState(new Request(h.window.location.href));
    assert.equal(h.buildArchiveHref(target), path);
    assert.equal(h.window.location.href, `https://todaycommunity.chiment.kr${path}`);
    assert.equal(h.canonical(), h.window.location.href);
    assert.equal(h.document.title, serverPage.title);
    assert.equal(h.headings[target], serverPage.heading);
    assert.equal(h.content('meta[name="description"]'), serverPage.description);
    assert.equal(h.content('meta[property="og:title"]'), serverPage.shareTitle);
    assert.equal(h.content('meta[property="og:url"]'), h.canonical());
    assert.equal(h.content('meta[name="twitter:description"]'), h.content('meta[name="description"]'));
    assert.equal(h.content('meta[name="robots"]'), "index,follow");
  }
  h.window.location.href = "https://todaycommunity.chiment.kr/agent-stack";
  h.hydrateStateFromUrl();
  assert.equal(h.document.title, "AI 활용갤(에활갤) 인기글 모음 | 오늘의 커뮤니티");
  assert.equal(h.canonical(), h.window.location.href);
});

test("private, search, cursor and malformed query views remain noindex until navigation clears the variant", () => {
  for (const query of ["q=AI", "page=2", "cursor=next", "page_size=50", "target=all&sort=comments", "target=all&target=all", "unknown=1"]) {
    const h = metadataHarness(`https://todaycommunity.chiment.kr/?${query}`);
    h.hydrateStateFromUrl();
    assert.equal(h.content('meta[name="robots"]'), "noindex,follow", query);
  }
  for (const [url, canonicalPath] of [["/favorites", "/favorites"], ["/?target=missing-archive", "/"], ["/?target=", "/"]]) {
    const h = metadataHarness(`https://todaycommunity.chiment.kr${url}`);
    h.hydrateStateFromUrl();
    assert.equal(h.content('meta[name="robots"]'), "noindex,nofollow");
    assert.equal(h.canonical(), `https://todaycommunity.chiment.kr${canonicalPath}`);
  }
  const h = metadataHarness("https://todaycommunity.chiment.kr/game-news?q=AI");
  h.hydrateStateFromUrl();
  h.state.search = "";
  h.syncStateToUrl();
  assert.equal(h.content('meta[name="robots"]'), "index,follow");
  h.state.feedbackSession = { authentication: "authenticated" };
  h.updatePageMetadata();
  assert.equal(h.content('meta[name="robots"]'), "noindex,follow");
  h.state.feedbackSession = { authentication: "guest" };
  h.document.body.dataset.privateRequest = "true";
  h.updatePageMetadata();
  assert.equal(h.content('meta[name="robots"]'), "noindex,follow");
});

test("referral and preview metadata retain the same indexing policy as the server", () => {
  for (const href of [
    "https://todaycommunity.chiment.kr/?utm_source=chatgpt.com",
    "https://todaycommunity.chiment.kr/game-news?utm_source=bing&msclkid=abc",
    "https://todaycommunity.chiment.kr/?utm_source=chatgpt.com&q=AI",
    "https://preview.todaycommunity.pages.dev/game-news",
    "http://localhost:8788/ai-practice",
    "https://todaycommunity.chiment.kr/?target=game-news",
  ]) {
    const h = metadataHarness(href);
    h.hydrateStateFromUrl();
    const serverPage = publicPageState(new Request(href));
    assert.equal(h.content('meta[name="robots"]'), serverPage.robots.replaceAll(" ", ""));
    assert.equal(h.document.title, serverPage.title);
    assert.equal(h.canonical(), serverPage.canonical);
  }
});

test("legacy navigation keeps filters, paging, tracking and fragments while writing a clean path", () => {
  const query = "q=AI&subject=tools&min_upvotes=5&min_comments=3&sort=upvotes&page_size=50&page=2&cursor=older&topic=7&archives=game-news&utm_source=bing";
  const h = metadataHarness(`https://todaycommunity.chiment.kr/?target=dcinside-agent-stack&${query}#archive-board`);
  h.hydrateStateFromUrl();
  assert.equal(h.state.target, "dcinside-agent-stack");
  h.syncStateToUrl();
  assert.equal(h.window.location.href, `https://todaycommunity.chiment.kr/agent-stack?${query}#archive-board`);

  h.window.location.href = "https://todaycommunity.chiment.kr/favorites?target=all&target=unknown&cursor=next%3A2%3A2";
  h.hydrateStateFromUrl();
  assert.equal(h.state.target, "favorites");
  assert.equal(h.buildArchiveHref(h.state.target), "/favorites");
  h.syncStateToUrl();
  assert.equal(h.window.location.href, "https://todaycommunity.chiment.kr/favorites?cursor=next%3A2%3A2");
});

test("calendar location round trips to the selected archive without changing canonical metadata", () => {
  const url = "https://todaycommunity.chiment.kr/munich?from=2026-08-31&to=2026-09-01";
  const app = metadataHarness(url + "&sort=comments");
  app.hydrateStateFromUrl();
  assert.equal(app.state.sortBy, "created_at");
  assert.equal(app.state.period.start, "2026-08-30T15:00:00");
  assert.equal(app.state.period.end, "2026-09-01T15:00:00");
  app.syncStateToUrl();
  assert.equal(app.window.location.href, url);
  app.window.location.href = "https://todaycommunity.chiment.kr/favorites?from=2026-08-31";
  app.hydrateStateFromUrl();
  assert.equal(app.state.period, null);
  app.syncStateToUrl();
  assert.equal(app.window.location.href, "https://todaycommunity.chiment.kr/favorites");
});

function filterRequestHarness({ waitForIdentity } = {}) {
  const timers = new Map();
  let timerId = 0;
  const requests = [];
  let saves = 0;
  const runtime = vm.createContext({
    document: { querySelector: () => ({ value: "", setAttribute(key, value) { this[key] = value; } }) },
    URLSearchParams,
    window: {
      clearTimeout(id) { timers.delete(id); },
      setTimeout(callback) { timers.set(++timerId, callback); return timerId; },
    },
    recordRequest(url) { requests.push(url); },
    recordSave() { saves += 1; },
    waitForIdentity,
  });
  vm.runInContext(`${appWithoutInitialization}\n
    syncStateToUrl = () => {};
    loadArchive = () => recordRequest(buildApiUrl());
    queueArchiveFilterPreferenceSave = () => recordSave();
    elements.searchInput.value = state.search;
    elements.subjectSelect.value = state.subject;
    elements.upvotesInput.value = state.minUpvotes;
    elements.commentsInput.value = state.minComments;
    elements.sortSelect.value = state.sortBy;
    elements.pageSizeSelect.value = state.pageSize;
    if (waitForIdentity) {
      elements.subjectSelect.options = [];
      hydrateStateFromUrl = setFiltersExpanded = syncTopicPanelForViewport = bindEvents =
        initializeGuestBanner = renderArchiveFilterControls = () => {};
      applyContentKindMode = syncAddedOrder;
      ensureFeedbackSession = async () => state.feedbackSession = await waitForIdentity;
      loadArchiveFilterPreference = async () => {
        state.archiveFilterLoaded = true;
        state.excludedArchiveKeys = new Set(["game-news"]);
      };
    }
    for (const node of [elements.periodFrom, elements.periodTo, elements.filterToggle]) {
      node.focus = () => { node.focused = true; };
      node.validity = { valid: true };
    }
    setFiltersExpanded = expanded => { elements.filterToggle.expanded = expanded; };
    globalThis.filterReview = { state, elements, buildApiUrl, handleFilterControlUpdate, applyPeriod,
      applyRecentPeriod, formatScanWindow,
      handleSearchCompositionStart, handleSearchCompositionEnd, syncAddedOrder, normalizeContentState,
      initialize, cancelFilterUpdate };
  `, runtime);
  return {
    ...runtime.filterReview, requests,
    get saves() { return saves; },
    flush() { const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()); },
  };
}

test("single-click Korean periods include today and apply once across year and leap day boundaries", () => {
  for (const [now, days, from, to] of [
    ["2026-12-31T15:00:00Z", 7, "2026-12-26", "2027-01-01"],
    ["2024-02-29T14:59:59.999Z", 1, "2024-02-29", "2024-02-29"],
    ["2024-02-29T15:00:00Z", 30, "2024-02-01", "2024-03-01"],
  ]) {
    const app = filterRequestHarness();
    const e = app.elements;
    e.searchInput.value = "새 글";
    e.periodFrom.value = "2020-01-01";
    e.periodTo.value = "2019-09-05";
    app.applyRecentPeriod(0, Date.parse(now));
    app.flush();
    assert.equal(app.requests.length, 0);
    app.applyRecentPeriod(days, Date.parse(now));
    app.flush();
    assert.equal(app.requests.length, 1);
    const params = new URL(app.requests[0], "https://example.com").searchParams;
    assert.equal(params.get("q"), "새 글");
    assert.equal(params.get("from"), from);
    assert.equal(params.get("to"), to);
    assert.equal(e.filterToggle.expanded, false);
    assert.ok(e.filterToggle.focused);
  }
});

test("search summaries distinguish the current scan from an archive total", () => {
  const { formatScanWindow } = filterRequestHarness();
  const sample = { count: 512, from: "2026-12-31", to: "2027-01-01" };
  assert.equal(formatScanWindow(sample, 0), "26.12.31~27.01.01 · 512개 중 0개 일치");
  assert.equal(formatScanWindow({ ...sample, from: "2027-01-01" }, 5), "27.01.01 · 512개 중 5개 일치");
  assert.equal(formatScanWindow({ ...sample, from: "2026-12-06", to: "2026-12-13" }, 5),
    "26.12.06~12.13 · 512개 중 5개 일치");
  assert.equal(formatScanWindow({ count: 38 }, 30), "38개 중 30개 일치");
  assert.equal(formatScanWindow({ count: 2 }, 30), "");
  assert.equal(formatScanWindow(undefined, 1), "");
  assert.equal(formatScanWindow({ count: 0 }, 0), "");
});

test("calendar edits hold drafts and apply once with the latest title, without resetting unrelated filters", () => {
  const app = filterRequestHarness();
  const e = app.elements;
  Object.assign(app.state, { target: "dcinside-agent-stack", page: 4, cursor: "older", rankJump: true });
  e.sortSelect.value = "added";
  e.periodFrom.value = "2026-10-01";
  e.periodTo.value = "2026-09-01";
  app.handleFilterControlUpdate({ target: e.periodFrom });
  app.handleFilterControlUpdate({ target: e.periodTo });
  app.applyPeriod(false);
  app.flush();
  assert.ok(e.periodTo.focused);
  assert.ok(e.periodError.textContent);
  assert.equal(app.state.page, 4);
  assert.equal(app.requests.length, 0);
  e.periodTo.value = "2026-10-01";
  e.searchInput.value = "모델";
  app.handleFilterControlUpdate({ target: e.searchInput });
  app.applyPeriod(false);
  app.flush();
  assert.equal(app.requests.length, 1);
  assert.equal(app.state.page, 1);
  assert.equal(app.state.rankJump, false);
  assert.equal(app.state.cursor, "");
  assert.equal(e.filterToggle.expanded, false);
  assert.ok(e.filterToggle.focused);
  assert.equal(e.sortSelect.disabled, true);
  assert.equal(e.addedOrder.hidden, true);
  assert.equal(e.periodChip.textContent, "2026-10-01 ×");
  const params = new URL(app.requests[0], "https://example.com").searchParams;
  assert.equal(params.get("q"), "모델");
  assert.equal(params.get("sort"), "created_at");
  assert.equal(params.get("from"), "2026-10-01");
  assert.equal(params.get("to"), "2026-10-01");
  app.applyPeriod(false);
  app.flush();
  assert.equal(app.requests.length, 1);
  app.applyPeriod(true);
  app.flush();
  assert.equal(app.requests.length, 2);
  assert.equal(e.sortSelect.disabled, false);
  assert.equal(e.addedOrder.hidden, false);
  assert.ok(e.periodChip.hidden);
  assert.equal(app.state.search, "모델");
  assert.doesNotMatch(app.requests[1], /[?&](from|to)=/);
});

test("calendar application during startup retains saved exclusions and uses the AI publication clock", async () => {
  for (const target of ["all", "ai-practice"]) {
    let resolve;
    const app = filterRequestHarness({ waitForIdentity: new Promise(r => { resolve = r; }) });
    app.state.target = target;
    const loading = app.initialize();
    app.elements.periodTo.value = "2026-10-01";
    app.applyPeriod(false);
    app.flush();
    assert.equal(app.requests.length, 0);
    resolve({ authentication: "authenticated" });
    await loading;
    assert.equal(app.requests.length, 1);
    assert.match(app.requests[0], /to=2026-10-01/);
    if (target === "all") assert.match(app.requests[0], /exclude_archive=game-news/);
    else assert.match(app.requests[0], /sort=first_published_at/);
    assert.equal(app.saves, 0);
  }
});

test("added order works for community and game listings and stays off AI and favorites", () => {
  const app = filterRequestHarness();
  for (const target of ["dcinside-singularity", "all", "game-news", "ai-practice", "favorites"]) {
    app.state.target = target;
    app.state.sortBy = "added";
    app.normalizeContentState();
    app.syncAddedOrder();
    const supported = !["ai-practice", "favorites"].includes(target);
    assert.equal(app.elements.addedOrder.hidden, !supported);
    assert.equal(app.elements.sortAddedOption.disabled, !supported);
    if (supported) {
      assert.equal(app.state.sortBy, "added");
      assert.equal(app.elements.addedOrder["aria-pressed"], "true");
      assert.match(app.buildApiUrl(), /sort=added/);
    } else if (target === "ai-practice") assert.equal(app.state.sortBy, "first_published_at");
  }
});

function hiddenCountHarness() {
  const pending = [];
  const runtime = vm.createContext({
    document: { querySelector: () => ({}) },
    fetch(url, options) {
      return new Promise((resolve, reject) => pending.push({ url, options,
        resolve: count => resolve({ ok: true, json: async () => ({ count }) }), reject }));
    },
  });
  vm.runInContext(`${appWithoutInitialization}\n
    globalThis.hiddenReview = { refreshHiddenCount, invalidateHiddenCount, elements };
  `, runtime);
  return { ...runtime.hiddenReview, pending };
}

test("simultaneous hidden count reads share one request without caching later reads", async () => {
  const app = hiddenCountHarness();
  const first = app.refreshHiddenCount();
  assert.equal(app.refreshHiddenCount(), first);
  assert.equal(app.pending.length, 1);
  assert.equal(app.pending[0].url, "/api/game-news/hidden?count_only=1");
  assert.equal(app.pending[0].options.cache, "no-store");
  app.pending[0].resolve(4);
  await first;
  assert.equal(app.elements.hiddenCount.textContent, "4");
  const next = app.refreshHiddenCount();
  assert.equal(app.pending.length, 2);
  app.pending[1].resolve(5);
  await next;
  assert.equal(app.elements.hiddenCount.textContent, "5");
});

test("visibility changes invalidate in-flight counts and ignore stale successes or failures", async () => {
  for (const staleFailure of [false, true]) {
    const app = hiddenCountHarness();
    const stale = app.refreshHiddenCount();
    app.invalidateHiddenCount();
    const fresh = app.refreshHiddenCount();
    app.pending[1].resolve(6);
    await fresh;
    if (staleFailure) app.pending[0].reject(new Error("old failure"));
    else app.pending[0].resolve(1);
    await stale;
    assert.equal(app.elements.hiddenCount.textContent, "6");
  }
});

test("early AI selection survives identity resolution and a later in-flight render", async () => {
  let resolve;
  const app = filterRequestHarness({ waitForIdentity: new Promise(r => { resolve = r; }) });
  Object.assign(app.state, { target: "ai-practice", page: 7, cursor: "prior", rankJump: true });
  const loading = app.initialize();
  app.elements.aiMaterial.value = "experience";
  app.handleFilterControlUpdate({ target: app.elements.aiMaterial });
  app.flush();
  assert.deepEqual(app.requests, []);
  resolve({ authentication: "guest" });
  await loading;
  assert.equal(app.requests.length, 1);
  assert.match(app.requests[0], /material=experience/);
  assert.equal(app.state.page, 1);
  assert.equal(app.state.rankJump, false);
  assert.equal(app.state.cursor, "");
  app.elements.aiMaterial.value = "reference";
  app.handleFilterControlUpdate({ target: app.elements.aiMaterial });
  app.syncAddedOrder();
  assert.equal(app.elements.aiMaterial.value, "reference");
  app.flush();
  assert.equal(app.requests.length, 2);
  assert.match(app.requests[1], /material=reference/);
  app.elements.aiMaterial.value = "no-issues";
  app.handleFilterControlUpdate({ target: app.elements.aiMaterial });
  app.cancelFilterUpdate();
  app.syncAddedOrder();
  app.flush();
  assert.equal(app.elements.aiMaterial.value, "reference");
  assert.equal(app.requests.length, 2);
});

test("startup filters keep saved exclusions and do not submit or overwrite unfinished Hangul", async () => {
  for (const composing of [true, false]) {
    let resolve;
    const app = filterRequestHarness({ waitForIdentity: new Promise(r => { resolve = r; }) });
    app.state.target = "all";
    const loading = app.initialize();
    app.elements.sortSelect.value = "added";
    app.handleFilterControlUpdate({ target: app.elements.sortSelect });
    if (composing) app.handleSearchCompositionStart();
    app.elements.searchInput.value = composing ? "게" : "게임";
    app.handleFilterControlUpdate({ target: app.elements.searchInput, isComposing: composing });
    resolve({ authentication: "authenticated" });
    await loading;
    assert.equal(app.requests.length, 1);
    const first = new URL(app.requests[0], "https://example.test");
    assert.equal(first.searchParams.get("sort"), "added");
    assert.equal(first.searchParams.get("q"), composing ? null : "게임");
    assert.deepEqual(first.searchParams.getAll("exclude_archive"), ["game-news"]);
    assert.equal(app.elements.searchInput.value, composing ? "게" : "게임");
    assert.equal(app.saves, 0);
  }
});

test("a committed search issues one request even after blur and whitespace-only edits", () => {
  const app = filterRequestHarness();
  app.elements.searchInput.value = "게임";
  app.handleFilterControlUpdate({ type: "input", target: app.elements.searchInput });
  app.flush();
  assert.equal(app.requests.length, 1);
  Object.assign(app.state, { page: 3, cursor: "third-page" });
  app.handleFilterControlUpdate({ type: "change", target: app.elements.searchInput });
  app.flush();
  app.elements.searchInput.value = " 게임  ";
  app.handleFilterControlUpdate({ type: "input", target: app.elements.searchInput });
  app.flush();
  assert.equal(app.requests.length, 1);
  assert.equal(app.state.page, 3);
  assert.equal(app.state.cursor, "third-page");
  app.elements.searchInput.value = "게임 출시";
  app.handleFilterControlUpdate({ type: "input", target: app.elements.searchInput });
  app.flush();
  assert.equal(app.requests.length, 2);
  assert.equal(app.state.page, 1);
  assert.equal(app.state.cursor, "");
});

test("IME cancels a pending partial search and waits through pauses for composition end", () => {
  const app = filterRequestHarness();
  app.elements.searchInput.value = "g";
  app.handleFilterControlUpdate({ type: "input", target: app.elements.searchInput });
  app.handleSearchCompositionStart();
  app.flush();
  app.elements.searchInput.value = "게";
  app.handleFilterControlUpdate({ type: "input", isComposing: true, target: app.elements.searchInput });
  app.flush();
  assert.equal(app.requests.length, 0);
  app.elements.searchInput.value = "게임";
  app.handleSearchCompositionEnd({ target: app.elements.searchInput });
  app.handleFilterControlUpdate({ type: "input", isComposing: false, target: app.elements.searchInput });
  app.flush();
  app.handleFilterControlUpdate({ type: "change", target: app.elements.searchInput });
  app.flush();
  assert.equal(app.requests.length, 1);
  assert.equal(new URL(app.requests[0], "https://example.test").searchParams.get("q"), "게임");
});

test("unchanged mixed-archive controls preserve a cursor cleared by normalization", () => {
  const app = filterRequestHarness();
  Object.assign(app.state, { target: "all", page: 4, cursor: "fourth-page" });
  app.handleFilterControlUpdate({ target: app.elements.searchInput });
  app.flush();
  assert.equal(app.requests.length, 0);
  assert.equal(app.state.cursor, "fourth-page");
  assert.equal(app.state.page, 4);
});

test("equivalent archive exclusion order shares a URL and does not repeat preference writes", () => {
  const app = filterRequestHarness();
  Object.assign(app.state, {
    target: "all", archiveFilterLoaded: true,
    feedbackSession: { authentication: "authenticated" },
    excludedArchiveKeys: new Set(["game-news", "fmkorea-munich"]),
  });
  const keyBefore = app.buildApiUrl();
  let unchecked = ["fmkorea-munich", "game-news"];
  app.elements.archiveFilterOptions.querySelectorAll = () => unchecked.map(key => ({
    checked: false, dataset: { archiveFilterKey: key },
  }));
  const event = { target: { matches: () => true } };
  app.handleFilterControlUpdate(event);
  app.flush();
  assert.equal(app.buildApiUrl(), keyBefore);
  assert.equal(app.requests.length, 0);
  assert.equal(app.saves, 0);
  unchecked = ["game-news"];
  app.handleFilterControlUpdate(event);
  app.flush();
  app.handleFilterControlUpdate(event);
  app.flush();
  assert.equal(app.requests.length, 1);
  assert.equal(app.saves, 1);
});

test("reselecting the current archive reloads page one and resets filters and cursors", async () => {
  const app = archiveRequestHarness();
  Object.assign(app.state, {
    page: 3, cursor: "old-cursor", search: "query", subject: "subject",
    topicId: 101, minUpvotes: 10, minComments: 20, sortBy: "comments", pageSize: 50,
  });
  await app.selectArchive("dcinside-singularity");
  assert.equal(app.calls.length, 1);
  const query = new URL(app.urls[0], "https://example.test").searchParams;
  assert.equal(query.get("target"), "dcinside-singularity");
  assert.equal(query.get("page"), "1");
  assert.equal(query.get("page_size"), "30");
  assert.equal(query.get("sort"), "created_at");
  assert.equal(query.get("min_upvotes"), "0");
  assert.equal(query.get("min_comments"), "0");
  for (const key of ["q", "subject", "topic", "cursor"]) assert.equal(query.has(key), false);
  assert.equal(app.state.page, 1);
  assert.equal(app.state.cursor, "");
  assert.equal(app.state.focusArchiveTabAfterLoad, true);

  await app.selectArchive("dcinside-singularity");
  assert.equal(app.calls.length, 2, "page one can also be refreshed");
});

test("reselecting a tab replaces its pending request and ignores the older response", async () => {
  let finishFetch;
  let count = 0;
  const app = archiveRequestHarness({ fetchImpl: () => ++count === 1
    ? new Promise((resolve) => { finishFetch = resolve; })
    : Promise.resolve(app.successfulResponse) });
  const pending = app.loadArchive();
  await app.selectArchive("dcinside-singularity");
  assert.equal(app.calls.length, 2);
  assert.equal(app.calls[0].signal.aborted, true);
  const renders = app.events.filter((event) => event.type === "render").length;
  finishFetch(app.successfulResponse);
  await pending;
  assert.equal(app.events.filter((event) => event.type === "render").length, renders);
});

test("an invalid initial search renders an input error and recovers after correction", async () => {
  const app = archiveRequestHarness();
  app.state.search = "가".repeat(17);
  await app.loadArchive();
  assert.equal(app.calls.length, 0);
  assert.equal(app.state.activeRequest, null);
  assert.equal(app.state.dataSource, "unavailable");
  assert.equal(app.state.archive.input_error, true);
  assert.match(app.state.archive.error, /16자 이내로 줄여 주세요/);
  assert.ok(app.events.some((event) => event.type === "render"));

  app.state.search = "가".repeat(16);
  await app.loadArchive();
  assert.equal(app.calls.length, 1);
  assert.equal(app.state.dataSource, "live");
  assert.equal(app.state.activeRequest, null);
  assert.equal(app.events.filter((event) => event.type === "validity").at(-1).value, "");
});

test("an invalid edit aborts the pending list and renders instead of leaving loading active", async () => {
  let finishFetch;
  const app = archiveRequestHarness({ fetchImpl: () => new Promise((resolve) => { finishFetch = resolve; }) });
  const pending = app.loadArchive();
  app.state.search = "가".repeat(17);
  await app.loadArchive();
  assert.equal(app.calls[0].signal.aborted, true);
  assert.equal(app.state.activeRequest, null);
  const rendered = app.events.filter((event) => event.type === "render").length;
  assert.equal(rendered, 1);
  assert.equal(app.state.archive.input_error, true);

  finishFetch(app.successfulResponse);
  await pending;
  assert.equal(app.events.filter((event) => event.type === "render").length, rendered);
  assert.equal(app.state.dataSource, "unavailable");
});

test("visibility refresh expiry survives reloads and is shared with already open tabs", async () => {
  const stored = new Map();
  const storage = {
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => stored.set(key, value),
  };
  let now = 1000;
  const options = { storage, now: () => now };
  const first = archiveRequestHarness(options);
  const alreadyOpenTab = archiveRequestHarness(options);
  first.markArchiveChanged();
  assert.deepEqual([...stored], [["tc-archive-refresh-until", "136000"]]);
  const reloaded = archiveRequestHarness(options);
  for (const app of [first, alreadyOpenTab, reloaded]) {
    await app.loadArchive();
    assert.equal(app.calls[0].cache, "no-store");
    assert.equal(app.calls[0].headers["x-tc-refresh"], "1");
  }

  now = 136001;
  await reloaded.loadArchive();
  assert.equal(reloaded.calls.at(-1).cache, "default");
  assert.equal(reloaded.calls.at(-1).headers["x-tc-refresh"], undefined);
});

test("an aborted HTTP error cannot replace a newer successful archive response", async () => {
  let requestCount = 0;
  let finishBody;
  let notifyBodyStarted;
  const bodyStarted = new Promise((resolve) => { notifyBodyStarted = resolve; });
  const app = archiveRequestHarness({
    fetchImpl: async () => {
      requestCount += 1;
      if (requestCount > 1) return app.successfulResponse;
      return {
        ok: false,
        status: 400,
        json() {
          notifyBodyStarted();
          return new Promise((resolve) => { finishBody = resolve; });
        },
      };
    },
  });
  const oldRequest = app.loadArchive();
  await bodyStarted;
  app.state.search = "new query";
  await app.loadArchive();
  assert.equal(app.state.dataSource, "live");
  const successfulArchive = app.state.archive;
  finishBody({ error: "old input failure" });
  await oldRequest;
  assert.equal(app.state.dataSource, "live");
  assert.equal(app.state.archive, successfulArchive);
});

test("blocked browser storage preserves current-tab visibility refresh", async () => {
  const unavailable = () => { throw new Error("storage unavailable"); };
  const app = archiveRequestHarness({ storage: { getItem: unavailable, setItem: unavailable } });
  app.markArchiveChanged();
  await app.loadArchive();
  assert.equal(app.calls[0].cache, "no-store");
  assert.equal(app.calls[0].headers["x-tc-refresh"], "1");
});

test("normalizePagination keeps cursor navigation without inventing a total", () => {
  assert.deepEqual(
    { ...normalizePagination({
      mode: "sequential",
      page: 3,
      page_size: 20,
      total_pages: null,
      quick_page_count: null,
      visible_from: 41,
      visible_to: 60,
      has_previous: true,
      has_next: true,
      previous_cursor: "previous-token",
      next_cursor: "next-token",
    }, null, 20) },
    {
      mode: "sequential",
      page: 3,
      page_size: 20,
      total_pages: null,
      quick_page_count: null,
      visible_from: 41,
      visible_to: 60,
      has_previous: true,
      has_next: true,
      previous_cursor: "previous-token",
      next_cursor: "next-token",
    }
  );
});

test("normalizeSignedInteger preserves valid negative recommendation counts", () => {
  assert.equal(normalizeSignedInteger(-7, 0), -7);
  assert.equal(normalizeSignedInteger("-12", 0), -12);
  assert.equal(normalizeSignedInteger("1,200", 0), 0);
  assert.equal(normalizeSignedInteger("3.5", 0), 0);
  assert.equal(normalizeSignedInteger("not-a-number", 0), 0);
});

test("createSubjectPreview counts combined emoji as one grapheme for any preview limit", () => {
  assert.equal(createSubjectPreview("☕작업잡담", 5), "☕작업잡담");
  assert.equal(createSubjectPreview("☕작업잡담", 3), "☕작업");
  assert.equal(createSubjectPreview("👨‍👩‍👧‍👦AI잡담", 5), "👨‍👩‍👧‍👦AI잡담");
  assert.equal(createSubjectPreview("👨‍👩‍👧‍👦AI잡담", 3), "👨‍👩‍👧‍👦AI");
  assert.equal(createSubjectPreview("양자 컴퓨팅", 3), "양자 컴");
});

test("splitSubjectGraphemes preserves combined emoji without Intl.Segmenter", () => {
  assert.deepEqual(
    Array.from(splitSubjectGraphemes("👨‍👩‍👧‍👦AI잡담")),
    ["👨‍👩‍👧‍👦", "A", "I", "잡", "담"]
  );
  assert.deepEqual(Array.from(splitSubjectGraphemes("👍🏽소식")), ["👍🏽", "소", "식"]);
  assert.deepEqual(Array.from(splitSubjectGraphemes("🇰🇷AI")), ["🇰🇷", "A", "I"]);
});

test("getArticleSourceLabel uses known aliases and future site identifiers", () => {
  const sources = [
    { source_key: "game-news-inven", site_name: "inven" },
    { source_key: "game-news-thisisgame", site_name: "thisisgame" },
    { source_key: "game-news-gamemeca", site_name: "gm" },
    { source_key: "game-news-gameinsight", site_name: "gi" },
  ];

  assert.equal(
    getArticleSourceLabel({ source_key: "game-news-inven" }, sources),
    "inv"
  );
  assert.equal(
    getArticleSourceLabel({ source_key: "game-news-thisisgame" }, sources),
    "tig"
  );
  assert.equal(
    getArticleSourceLabel({ source_key: "game-news-gamemeca" }, sources),
    "gm"
  );
  assert.equal(
    getArticleSourceLabel({ source_key: "game-news-gameinsight" }, sources),
    "gi"
  );
  assert.equal(
    getArticleSourceLabel({ source_key: "game-news-gamefocus" }),
    "gam"
  );
});

test("getArticleSubjectLabel shortens only the requested game-news topics", () => {
  assert.equal(getArticleSubjectLabel("business"), "biz");
  assert.equal(getArticleSubjectLabel("development"), "dev");
  assert.equal(getArticleSubjectLabel("release"), "launch");
  assert.equal(getArticleSubjectLabel("technology"), "tech");
  assert.equal(getArticleSubjectLabel("other"), "etc");
  assert.equal(getArticleSubjectLabel("store"), "store");
  assert.equal(getArticleSubjectLabel("platform"), "store");
  assert.equal(getArticleSubjectLabel("policy"), "policy");
  assert.equal(getArticleSubjectLabel("esports"), "esports");
});

test("getPageSequence exposes a seven-page window around middle pages", () => {
  const cases = [
    [1, 20, [1, 2, 3, 4, "ellipsis", 20]],
    [5, 20, [1, 2, 3, 4, 5, 6, 7, 8, "ellipsis", 20]],
    [6, 20, [1, 2, 3, 4, 5, 6, 7, 8, 9, "ellipsis", 20]],
    [10, 20, [1, "ellipsis", 7, 8, 9, 10, 11, 12, 13, "ellipsis", 20]],
    [16, 20, [1, "ellipsis", 13, 14, 15, 16, 17, 18, 19, 20]],
    [20, 20, [1, "ellipsis", 17, 18, 19, 20]],
  ];

  for (const [currentPage, totalPages, expected] of cases) {
    assert.deepEqual(
      pageSequence(currentPage, totalPages),
      expected,
      `Unexpected page sequence for page ${currentPage} of ${totalPages}`
    );
  }
});

test("getPageSequence includes every page when the total is small", () => {
  for (let totalPages = 1; totalPages <= 7; totalPages += 1) {
    const expected = Array.from({ length: totalPages }, (_, index) => index + 1);

    for (let currentPage = 1; currentPage <= totalPages; currentPage += 1) {
      assert.deepEqual(pageSequence(currentPage, totalPages), expected);
    }
  }
});

test("getPageSequence always returns ordered, unique, in-range page numbers", () => {
  for (let totalPages = 1; totalPages <= 50; totalPages += 1) {
    for (let currentPage = 1; currentPage <= totalPages; currentPage += 1) {
      const numbers = pageSequence(currentPage, totalPages).filter(
        (entry) => typeof entry === "number"
      );

      assert.deepEqual(numbers, [...numbers].sort((left, right) => left - right));
      assert.equal(numbers.length, new Set(numbers).size);
      assert.ok(numbers.every((page) => Number.isInteger(page) && page >= 1 && page <= totalPages));
    }
  }
});

test("parsePageJump accepts integer strings and numbers within the available pages", () => {
  for (const [value, expected] of [
    ["1", 1],
    ["7", 7],
    ["20", 20],
    [1, 1],
    [7, 7],
    [20, 20],
  ]) {
    assert.equal(parsePageJump(value, 20), expected);
  }
});

test("parsePageJump rejects empty, non-integer, non-numeric, and out-of-range values", () => {
  for (const value of [
    "",
    "   ",
    0,
    "0",
    -1,
    "-1",
    1.5,
    "1.5",
    "page 5",
    Number.NaN,
    Number.POSITIVE_INFINITY,
    21,
    "21",
  ]) {
    assert.equal(parsePageJump(value, 20), null, `Expected ${String(value)} to be rejected`);
  }
});


function filteredPageResponse(url, lastPage = 8) {
  const params = new URL(url, "https://example.com").searchParams;
  const page = Number((params.get("cursor") || "cursor-1").split("-")[1]);
  return { ok: true, json: async () => ({
    target: "dcinside-singularity", posts: [{ title: params.get("q") }],
    pagination: { mode: "sequential", page, page_size: 30, has_previous: page > 1,
      has_next: page < lastPage, previous_cursor: page > 1 ? `cursor-${page - 1}` : null,
      next_cursor: page < lastPage ? `cursor-${page + 1}` : null },
  }) };
}

test("filtered quick numbers use one request and retain only fresh forward starts", async () => {
  const app = archiveRequestHarness({ fetchImpl: url => {
    const params = new URL(url, "https://example.com").searchParams;
    if (!params.get("seek")) return filteredPageResponse(url);
    const page = Number(params.get("seek"));
    const seek_cursors = Object.fromEntries(Array.from({ length: page - 1 }, (_, i) => [i + 2, "cursor-" + (i + 2)]));
    return { ok: true, json: async () => ({ target: "dcinside-singularity", posts: [],
      pagination: { mode: "sequential", page, page_size: 30, has_previous: true, has_next: true,
        next_cursor: "cursor-" + (page + 1), seek_cursors } }) };
  } });
  app.state.search = "post";
  app.state.page = 5;
  await app.loadArchive();
  assert.equal(app.calls.length, 1);
  assert.equal(app.state.cursor, "cursor-5");
  assert.equal(app.state.page, 5);
  assert.equal(new URL(app.urls[0], "https://example.com").searchParams.get("seek"), "5");
  app.state.cursor = "";
  app.state.page = 3;
  await app.loadArchive();
  assert.equal(app.calls.length, 2);
  assert.equal(app.state.cursor, "cursor-3");
  assert.equal(new URL(app.urls[1], "https://example.com").searchParams.has("seek"), false);
});

test("legacy filtered quick jumps walk at most five windows and reuse only matching fresh boundaries", async () => {
  let now = 1000;
  const app = archiveRequestHarness({ now: () => now, fetchImpl: url => filteredPageResponse(url) });
  app.state.search = "post";
  app.state.page = 5;
  await app.loadArchive();
  assert.equal(app.calls.length, 5);
  assert.equal(app.state.page, 5);
  assert.equal(app.state.cursor, "cursor-5");
  app.state.page = 3;
  app.state.cursor = "";
  await app.loadArchive();
  assert.equal(app.calls.length, 6);
  assert.equal(new URL(app.urls.at(-1), "https://example.com").searchParams.get("cursor"), "cursor-3");
  app.state.sortBy = "comments";
  app.state.cursor = "";
  await app.loadArchive();
  assert.equal(app.calls.length, 9, "sort changes discard earlier boundaries");
  now += 16_000;
  app.state.cursor = "";
  await app.loadArchive();
  assert.equal(app.calls.length, 12, "expired boundaries are rebuilt");
});

test("filtered quick jumps stop at an earlier real end and update the URL state", async () => {
  const app = archiveRequestHarness({ fetchImpl: url => filteredPageResponse(url, 2) });
  app.state.search = "post";
  app.state.page = 5;
  await app.loadArchive();
  assert.equal(app.calls.length, 2);
  assert.equal(app.state.page, 2);
  assert.equal(app.state.cursor, "cursor-2");
  assert.equal(app.state.archive.pagination.has_next, false);
});

test("changing filters aborts an in-flight quick jump without showing its late result", async () => {
  let finishSecond;
  let enteredSecond;
  const second = new Promise(resolve => { enteredSecond = resolve; });
  const app = archiveRequestHarness({ fetchImpl: url => {
    const params = new URL(url, "https://example.com").searchParams;
    if (params.get("q") === "old" && params.get("cursor") === "cursor-2") {
      enteredSecond();
      return new Promise(resolve => { finishSecond = () => resolve(filteredPageResponse(url)); });
    }
    return filteredPageResponse(url);
  } });
  app.state.search = "old";
  app.state.page = 5;
  const pending = app.loadArchive();
  await second;
  app.state.search = "new";
  app.state.page = 1;
  app.state.cursor = "";
  await app.loadArchive();
  finishSecond();
  await pending;
  assert.equal(app.calls.length, 3);
  assert.equal(app.state.page, 1);
  assert.equal(app.state.archive.posts[0].title, "new");
});
