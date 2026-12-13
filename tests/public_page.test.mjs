import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { publicPageState } from "../functions/_public-page.js";
import { communityDateLabel } from "../dashboard/archive-routes.js";
import { onRequestGet as loadArchive } from "../functions/api/archive.js";

const pageSource = await readFile(new URL("../functions/_public-page.js", import.meta.url), "utf8");
const routesSource = await readFile(new URL("../dashboard/archive-routes.js", import.meta.url), "utf8");
const template = await readFile(new URL("../dashboard/index.html", import.meta.url), "utf8");
const about = await readFile(new URL("../dashboard/about.html", import.meta.url), "utf8");
const privacy = await readFile(new URL("../dashboard/privacy.html", import.meta.url), "utf8");
const origin = "https://todaycommunity.chiment.kr";
const legacyOrigin = "https://todaycommunity.pages.dev";
const archivePaths = [
  ["dcinside-singularity", "/"], ["dcinside-agent-stack", "/agent-stack"], ["fmkorea-munich", "/munich"],
  ["game-news", "/game-news"], ["ai-practice", "/ai-practice"], ["all", "/all"],
];
const literalAiPost = {
  title: 'h_<hex10> " onmouseover="bad() <script>bad()</script>',
  summary: '경로 h_<hex10> & </script><script id="ai-summary-injected">bad()</script>',
  original_title: '<img src=x onerror="bad()"> h_<hex10>',
  publisher: '<svg onload="bad()">', subject: '<b>프로젝트 운영</b>',
};

// Exercise the platform HTMLRewriter rather than substituting a regex HTML mock.
const runtime = new Miniflare(convertV4MiniflareOptions({
  compatibilityDate: "2026-08-01",
  cf: false,
  telemetry: { enabled: false },
  bindings: { TEMPLATE: template, ABOUT: about, PRIVACY: privacy },
  modules: [
    { type: "ESModule", path: "public-page-fixture.js", contents: `
import { servePublicDocument } from "./functions/_public-page.js";
export default {
  async fetch(request, env, execution) {
    let apiRequest = null;
    let apiCalls = 0;
    const context = { request, env,
      waitUntil: promise => execution.waitUntil(promise),
      next: async (assetRequest = request) => {
        const path = new URL(assetRequest.url).pathname;
        const asset = ({ "/": env.TEMPLATE, "/about": env.ABOUT, "/privacy": env.PRIVACY })[path];
        if (!asset) return new Response(null, { status: 404 });
        if (assetRequest.headers.has("if-none-match")) return new Response(null, { status: 304 });
        return new Response(assetRequest.method === "HEAD" ? null : asset, { headers: {
          "content-type": "text/html; charset=UTF-8", "etag": "old-static-etag",
          "cache-control": "public, max-age=3600", "last-modified": "Mon, 19 Oct 2026 00:00:00 GMT"
        } });
      }
    };
    const response = await servePublicDocument(context, async inner => {
      apiCalls++;
      apiRequest = inner.request;
      const target = new URL(inner.request.url).searchParams.get("target");
      if (request.headers.has("x-test-failure")) return new Response("Unavailable", {status: 503});
      const payload = {
        target, archive: {archive_key: target, display_name: "fixture"}, archives: [],
        sources: [{source_key: "game-news-inven", site_name: "inven"}],
        summary: {total_posts: 2, latest_seen_at: "2026-10-19T02:00:00Z"},
        pagination: {page: 1, page_size: 30, has_next: false},
        runs: [],
        topic_trends: request.headers.has("x-test-no-topics") ? null : {
          window_hours: 24, generated_at: "2026-10-19T02:00:00Z",
          eligible_post_count: 1800, analyzed_post_count: 1500,
          topics: request.headers.has("x-test-empty-topics") ? [] : [
            {topic_id: 17, label: '모델 비교 <img src=x onerror="bad()"> & 활용', post_count: 1234,
              representative_posts: [{post_id: 1234, title: '근거 <script>bad()</script>', post_url: 'https://example.com/topic?a=1&b=2'}]},
            {topic_id: 18, label: "AI 도구", post_count: -2,
              representative_posts: [{title: 'invalid source', post_url: 'javascript:bad()'}, {title: 'missing URL'}]},
            {topic_id: '19" onclick="bad()', label: "invalid identifier", post_count: 9},
            {topic_id: 0, label: "zero identifier", post_count: 9},
            {topic_id: 20, label: " ", post_count: 9},
          ],
        },
        posts: request.headers.has("x-test-empty") ? [] : [
          {post_id: 1, external_post_id: "123", archive_key: target === "all" ? "game-news" : target,
            source_key: "game-news-inven", subject: target === "ai-practice" ? "생활 비서" : "release", title: '실제 저장 글 <script>alert("x")</script> & 제목',
            post_url: 'https://example.com/article?id=123&title="hello"', upvotes: 3, comments: 2,
            created_at: "2026-10-18T22:00:00Z", created_at_basis: "first_seen",
            first_seen_at: "2026-11-05T00:00:00Z", original_title: 'Original <script>unsafe()</script>',
            summary: '소개에 따르면 업무를 자동화했다. <img src=x onerror="bad()">',
            publisher: "Hermes", content_kind: "reference", evidence_level: "introduction"},
          {post_id: 2, archive_key: target, title: '</script><script id="injected">bad()</script>',
            post_url: "javascript:alert(1)", created_at: "invalid"}
        ]
      };
      if (request.headers.has("x-test-ai-literal-markup")) Object.assign(payload.posts[0], ${JSON.stringify(literalAiPost)});
      if (request.headers.has("x-test-source-clock")) payload.posts[0].created_at_basis = "source";
      const headers = {"content-type": "application/json"};
      if (!request.headers.has("x-test-legacy-cache")) headers["x-tc-expires-at"] = String(Date.now() + 4000);
      if (request.headers.has("x-test-live")) {
        headers["x-tc-cache"] = "bypass";
        headers["cache-control"] = "no-store";
        headers["x-tc-expires-at"] = String(Date.now());
      }
      if (request.headers.has("x-test-expired")) headers["x-tc-expires-at"] = String(Date.now() - 1000);
      return new Response(JSON.stringify(payload), {headers});
    });
    const result = new Response(response.body, response);
    result.headers.set("x-test-api-url", apiRequest?.url || "not-called");
    result.headers.set("x-test-api-calls", String(apiCalls));
    result.headers.set("x-test-api-cookie", apiRequest?.headers.get("cookie") || "absent");
    result.headers.set("x-test-api-refresh", apiRequest?.headers.get("x-tc-refresh") || "absent");
    return result;
  }
}` },
    { type: "ESModule", path: "functions/_public-page.js", contents: pageSource },
    { type: "ESModule", path: "dashboard/archive-routes.js", contents: routesSource },
  ],
}));
after(async () => runtime.dispose());

async function page(path = "/", headers = {}, host = origin) {
  const response = await runtime.dispatchFetch(`${host}${path}`, { headers, redirect: "manual" });
  return { response, html: await response.text() };
}

function bootstrap(html) {
  const match = html.match(/<script id="archive-bootstrap" type="application\/json">([\s\S]*?)<\/script>/);
  return match ? JSON.parse(match[1]) : null;
}

test("public archives have distinct titles, descriptions and canonical URLs", async () => {
  const titles = new Set();
  const descriptions = new Set();
  for (const [target, path] of archivePaths) {
    const { response, html } = await page(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-robots-tag"), "index, follow");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("etag"), null);
    assert.equal(response.headers.get("last-modified"), null);
    assert.ok(html.includes(`rel="canonical" href="${origin}${path}"`));
    titles.add(html.match(/<title>([^<]+)<\/title>/)[1]);
    descriptions.add(html.match(/name="description"\s+content="([^"]+)"/)[1]);
    const expectedPage = publicPageState(new Request(`${origin}${path}`));
    assert.ok(html.includes(`<h1 id="archive-title" tabindex="-1">${expectedPage.heading}</h1>`));
    assert.equal((html.match(/<h1(?:\s|>)/g) || []).length, 1);
    const selectedTabs = [...html.matchAll(/<a\s[^>]*class="archive-tab"[^>]*aria-selected="true"[^>]*href="([^"]+)"/g)];
    assert.deepEqual(selectedTabs.map(match => match[1]), [path]);
    assert.ok(html.includes(`property="og:title" content="${expectedPage.heading} | 오늘의 커뮤니티"`));
    if (expectedPage.selection) {
      assert.ok(html.includes(`<span>${expectedPage.selection.description} <a class="selection-guide-link" href="${expectedPage.selection.url}">선별 기준</a></span>`));
      assert.ok(html.includes(`name="description" content="${expectedPage.description}"`));
    } else {
      assert.doesNotMatch(html, /class="selection-guide-link"/);
    }
    assert.match(html, /class="board-row post-row" role="row"/);
    assert.match(html, /href="https:\/\/example.com\/article\?id=123&amp;title=%22hello%22"/);
    assert.match(html, /aria-busy="false"/);
    assert.match(html, ["ai-practice", "game-news", "all"].includes(target)
      ? /class="board-cell cell-date numeric-cell" role="cell">-<\/span>/ : /26\.10\.19/);
    const seed = bootstrap(html);
    assert.equal(seed.version, 1);
    assert.equal(seed.payload.target, target);
    const sort = target === "ai-practice" ? "first_published_at" : "created_at";
    assert.equal(seed.api_url, `/api/archive?target=${target}&page=1&page_size=30&min_upvotes=0&min_comments=0&sort=${sort}&view=list`);
    assert.match(html, target === "ai-practice" ? /개 저장 · 새로 추가된 순/ : /개 저장 · 최신순/);
    if (target === "ai-practice") {
      assert.match(html, /<option value="first_published_at" selected="">새로 추가된 순<\/option>/);
      assert.match(html, /<option value="created_at" hidden="" disabled="">최신순<\/option>/);
    }
    assert.equal(new URL(response.headers.get("x-test-api-url")).searchParams.get("page_size"), "30");
    assert.equal(response.headers.get("x-test-api-cookie"), "absent");
    if (target === "all") {
      assert.ok(html.indexOf('id="source-column-label"') < html.indexOf('id="subject-column-label"'));
      assert.match(html, /data-content-kind="mixed"/);
    }
  }
  assert.equal(titles.size, archivePaths.length);
  assert.equal(descriptions.size, archivePaths.length);
  const root = await page();
  assert.equal(bootstrap(root.html).payload.target, "dcinside-singularity");
});

test("initial community HTML includes escaped topic names and counts from the same single public read", async () => {
  const { response, html } = await page();
  assert.equal(response.headers.get("x-test-api-calls"), "1");
  assert.match(html, /<aside[^>]+id="topic-panel"[^>]*>/);
  assert.match(html, /class="topic-source"[^>]*data-open-post="1234"/);
  assert.doesNotMatch(html.match(/<aside[^>]+id="topic-panel"[^>]*>/)[0], /hidden/);
  assert.equal((html.match(/class="topic-entry"/g) || []).length, 2);
  assert.match(html, /data-topic-id="17" aria-pressed="false"/);
  assert.match(html, /모델 비교 &lt;img src=x onerror=&quot;bad\(\)&quot;&gt; &amp; 활용/);
  assert.match(html, /class="topic-count">\(1,234개\)<\/span>/);
  assert.match(html, /class="topic-count">\(0개\)<\/span>/);
  assert.doesNotMatch(html, /<img src=x|onclick="bad|data-topic-id="(?:0|19|20)"/);
  assert.match(html, /24시간 기준 · 10\. 19\. 11:00 갱신/);
  assert.match(html, /수집 글 1,800개 중 1,500개의 제목·말머리/);
  assert.match(html, /class="topic-source" href="https:\/\/example.com\/topic\?a=1&amp;b=2"/);
  assert.match(html, /대표 글: 근거 &lt;script&gt;bad\(\)&lt;\/script&gt;/);
  assert.equal((html.match(/class="topic-source"/g) || []).length, 1);
  assert.doesNotMatch(html, /반복해서 다뤄진 토픽이 아직 없습니다/);
  assert.equal(bootstrap(html).payload.topic_trends.topics[0].post_count, 1234);
  for (const [headers, message] of [
    [{"x-test-empty-topics": "1"}, "반복해서 다뤄진 토픽이 아직 없습니다."],
    [{"x-test-no-topics": "1"}, "첫 토픽 분석이 완료되면 여기에 표시됩니다."],
  ]) {
    const empty = await page("/", headers);
    assert.match(empty.html, new RegExp(`<p class="topic-empty" id="topic-empty"[^>]*>${message}</p>`));
    assert.doesNotMatch(empty.html.match(/<p[^>]+id="topic-empty"[^>]*>/)[0], /hidden/);
    assert.doesNotMatch(empty.html, /class="topic-entry"/);
  }
});

test("topics are not rendered for mixed, article, filtered, private or failed responses", async () => {
  for (const [path, headers] of [
    ["/all", {}], ["/game-news", {}], ["/?topic=17", {}],
    ["/", {cookie: "__Host-tc_authenticated=private"}], ["/", {"x-test-failure": "1"}],
  ]) {
    const { html } = await page(path, headers);
    assert.doesNotMatch(html, /class="topic-entry"/);
    assert.match(html.match(/<aside[^>]+id="topic-panel"[^>]*>/)[0], /hidden/);
  }
});

test("untrusted stored strings cannot escape a row, link attribute, or bootstrap JSON", async () => {
  const { html } = await page();
  assert.doesNotMatch(html, /<script id="injected">|<script>alert|href="javascript:/);
  assert.match(html, /&lt;script&gt;alert/);
  assert.match(html, /\\u003c\/script\\u003e/);
  assert.equal(bootstrap(html).payload.posts[1].title, '</script><script id="injected">bad()</script>');
});

test("private cookie/authorization requests never read or serialize archive data", async () => {
  for (const headers of [{ cookie: "__Host-tc_authenticated=private-secret" },
    { cookie: "other=value; __Host-tc_admin=private-secret" }, { authorization: "Bearer private-secret" }]) {
    const { response, html } = await page("/all", headers);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-test-api-url"), "not-called");
    assert.equal(response.headers.get("x-robots-tag"), "noindex, follow");
    assert.match(html, /data-private-request="true"/);
    assert.equal(bootstrap(html), null);
    assert.doesNotMatch(html, /private-secret|실제 저장 글/);
  }
  const ordinary = await page("/", {cookie: "unrelated=value"});
  assert.ok(bootstrap(ordinary.html));
  assert.equal(ordinary.response.headers.get("x-test-api-cookie"), "absent");
});

test("filter/page/search URLs stay noindex and cannot receive mismatched default rows", async () => {
  for (const query of ["q=secret-search", "subject=private-subject", "min_upvotes=10", "min_comments=5",
    "page=2", "page_size=50", "cursor=private-cursor", "sort=comments", "topic=1",
    "exclude_archive=game-news", "archives=game-news", "unknown_parameter=test"]) {
    const { response, html } = await page(`/?${query}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-test-api-url"), "not-called");
    assert.equal(response.headers.get("x-robots-tag"), "noindex, follow");
    assert.equal(bootstrap(html), null);
    assert.doesNotMatch(html, /secret-search|private-subject|private-cursor|실제 저장 글/);
  }
});

test("favorites, retired or unknown targets and preview hosts cannot be indexed", async () => {
  for (const [path, expectedStatus] of [["/favorites", 200], ...["dcinside-zeus-pride", "unknown", "private-archive", "", "constructor", "unknown&target=all"].map(target => [`/?target=${target}`, 404])]) {
    const { response, html } = await page(path);
    assert.equal(response.status, expectedStatus);
    assert.equal(response.headers.get("location"), null);
    assert.equal(response.headers.get("x-test-api-url"), "not-called");
    assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.equal(bootstrap(html), null);
  }
  const preview = await page("/game-news", {}, "https://preview.todaycommunity.pages.dev");
  assert.equal(preview.response.status, 200);
  assert.equal(preview.response.headers.get("x-robots-tag"), "noindex, follow");
  assert.match(preview.html, /rel="canonical" href="https:\/\/todaycommunity\.chiment\.kr\/game-news"/);
});

test("legacy target URLs return a single GET or HEAD 301 on production, preview and local hosts", async () => {
  for (const host of [origin, legacyOrigin, "https://preview.todaycommunity.pages.dev", "http://localhost:8788", "http://127.0.0.1:8788"]) {
    const destination = host === legacyOrigin ? origin : host;
    for (const [target, path] of [...archivePaths, ["favorites", "/favorites"]]) {
      for (const method of ["GET", "HEAD"]) {
        const query = "q=agent%20tools&utm_source=chatgpt.com&page=2&q=AI";
        const result = await runtime.dispatchFetch(`${host}/?target=${target}&${query}`, { method, redirect: "manual" });
        assert.equal(result.status, 301);
        assert.equal(result.headers.get("location"), `${destination}${path}?${query}`);
        assert.equal(result.headers.get("x-test-api-calls"), "0");
        assert.equal(await result.text(), "");
        const final = await runtime.dispatchFetch(result.headers.get("location"), { method, redirect: "manual" });
        assert.equal(final.status, 200);
        assert.equal(final.headers.get("location"), null);
        await final.text();
      }
    }
  }
});

test("duplicate targets and trailing slashes normalize to the final document in one hop", async () => {
  for (const host of [origin, legacyOrigin, "https://preview.todaycommunity.pages.dev"]) {
    const destination = host === legacyOrigin ? origin : host;
    const cases = [
      ["/?target=all&%74arget=game-news&page=2", "/all?page=2"],
      ["/?target=dcinside-singularity", "/"],
      ["/game-news?target=all&target=unknown&q=AI", "/game-news?q=AI"],
      ...["/agent-stack", "/munich", "/game-news", "/ai-practice", "/all", "/favorites"]
        .map(path => [`${path}/?utm_source=search`, `${path}?utm_source=search`]),
      ["/favorites/?target=all&cursor=next%3A2%3A2", "/favorites?cursor=next%3A2%3A2"],
    ];
    for (const [path, expected] of cases) {
      const { response } = await page(path, {}, host);
      assert.equal(response.status, 301, path);
      assert.equal(response.headers.get("location"), `${destination}${expected}`);
      const final = await page(expected, {}, destination);
      assert.equal(final.response.status, 200);
      assert.equal(final.response.headers.get("location"), null);
    }
  }
  const { response } = await page("/?target=unknown&target=all", {}, legacyOrigin);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
});

test("the old production host moves clean documents and leaves preview and information assets on their hosts", async () => {
  for (const path of [...archivePaths.map(([, path]) => path), "/favorites", "/about", "/privacy"]) {
    const { response } = await page(`${path}?utm_source=old`, {}, legacyOrigin);
    assert.equal(response.status, 301);
    assert.equal(response.headers.get("location"), `${origin}${path}?utm_source=old`);
  }
  for (const [path, asset] of [["/about", about], ["/privacy", privacy]]) {
    for (const host of [origin, "https://preview.todaycommunity.pages.dev", "http://localhost:8788"]) {
      const { response, html } = await page(path, {}, host);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("etag"), "old-static-etag");
      assert.equal(response.headers.get("x-robots-tag"), host === origin ? null : "noindex, follow");
      assert.equal(html, asset);
    }
    const head = await runtime.dispatchFetch(`${legacyOrigin}${path}`, { method: "HEAD", redirect: "manual" });
    assert.equal(head.status, 301);
    assert.equal(head.headers.get("location"), `${origin}${path}`);
  }
  for (const host of ["https://preview.todaycommunity.pages.dev", "http://localhost:8788", "http://127.0.0.1:8788"]) {
    const { response } = await page("/munich", {}, host);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("location"), null);
    assert.equal(response.headers.get("x-robots-tag"), "noindex, follow");
  }
});

test("information paths with trailing slashes normalize in a single GET or HEAD 301", async () => {
  const query = "?utm_source=old&q=two%20words";
  for (const path of ["/about", "/privacy"]) {
    for (const host of [legacyOrigin, origin, "https://preview.todaycommunity.pages.dev", "http://localhost:8788"]) {
      const destination = host === legacyOrigin ? origin : host;
      for (const method of ["GET", "HEAD"]) {
        const response = await runtime.dispatchFetch(`${host}${path}/${query}`, { method, redirect: "manual" });
        assert.equal(response.status, 301);
        assert.equal(response.headers.get("location"), `${destination}${path}${query}`);
        assert.equal(await response.text(), "");
        const final = await runtime.dispatchFetch(response.headers.get("location"), { method, redirect: "manual" });
        assert.equal(final.status, 200);
        assert.equal(final.headers.get("location"), null);
        await final.text();
      }
    }
  }
});

test("archive outages return a retryable 503 instead of indexing an empty success", async () => {
  const { response, html } = await page("/", { "x-test-failure": "1" });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "60");
  assert.equal(response.headers.get("x-robots-tag"), "noindex, follow");
  assert.equal(bootstrap(html), null);
  assert.match(html, /잠시 후 다시 시도/);
  const empty = await page("/", { "x-test-empty": "1" });
  assert.equal(empty.response.status, 200);
  assert.match(empty.html, /아직 저장된 글이 없습니다/);
});

test("bootstrap expiry never exceeds the existing API cache lifetime and refresh bypass survives", async () => {
  const started = Date.now();
  const { response, html } = await page("/", { "x-tc-refresh": "1" });
  assert.equal(response.headers.get("x-test-api-refresh"), "1");
  const seed = bootstrap(html);
  assert.ok(seed.expires_at >= started && seed.expires_at <= Date.now() + 4000);
  const live = await page("/", { "x-test-live": "1", "cache-control": "no-cache" });
  const liveSeed = bootstrap(live.html);
  assert.equal(live.response.headers.get("cache-control"), "private, no-store");
  assert.ok(liveSeed.expires_at > Date.now() && liveSeed.expires_at <= Date.now() + 15000);
  const expired = await page("/", { "x-test-expired": "1" });
  assert.ok(bootstrap(expired.html).expires_at < Date.now());
  const legacy = await page("/", { "x-test-legacy-cache": "1" });
  assert.equal(bootstrap(legacy.html).expires_at, 0);
});

test("page policy is independent of user agent and never copies request secrets into canonical", () => {
  const normal = publicPageState(new Request("https://todaycommunity.chiment.kr/game-news"));
  const crawler = publicPageState(new Request("https://todaycommunity.chiment.kr/game-news", { headers: { "user-agent": "Googlebot" } }));
  assert.deepEqual(normal, crawler);
  const filtered = publicPageState(new Request(`${origin}/game-news?q=secret`));
  assert.equal(filtered.canonical, normal.canonical);
  assert.equal(filtered.renderArchive, false);
});

test("referral parameters preserve the public first HTML and clean canonical without admitting filters", async () => {
  for (const path of ["/?utm_source=chatgpt.com", "/game-news?utm_source=bing&utm_campaign=news&msclkid=abc"]) {
    const { response, html } = await page(path);
    assert.equal(response.headers.get("x-robots-tag"), "index, follow");
    assert.equal(response.headers.get("x-test-api-calls"), "1");
    assert.ok(bootstrap(html));
    assert.doesNotMatch(html.match(/rel="canonical" href="([^"]+)"/)[1], /utm_|msclkid/);
    const tabs = [...html.matchAll(/<a\s[^>]*class="archive-tab"[^>]*>/g)];
    assert.equal(tabs.length, 6);
    for (const [tab] of tabs) assert.match(tab, /tabindex="0"/);
  }
  for (const query of ["utm_source=chatgpt.com&q=AI", "utm_source=x&token=private"]) {
    const { response, html } = await page(`/?${query}`);
    assert.equal(response.headers.get("x-robots-tag"), "noindex, follow");
    assert.equal(bootstrap(html), null);
  }
});

test("conditional asset and HEAD requests keep the dynamic status and robots policy", async () => {
  const conditional = await page("/game-news", { "if-none-match": "old-static-etag", range: "bytes=0-50" });
  assert.equal(conditional.response.status, 200);
  assert.ok(bootstrap(conditional.html));
  for (const [path, status] of [["/game-news", 200], ["/?target=unknown", 404]]) {
    const response = await runtime.dispatchFetch(`https://todaycommunity.chiment.kr${path}`, {method: "HEAD"});
    assert.equal(response.status, status);
    assert.equal(await response.text(), "");
    assert.equal(response.headers.get("x-test-api-url"), "not-called");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("x-robots-tag"), status === 404 ? "noindex, nofollow" : "index, follow");
  }
});

test("API expiry is absolute, preserved on cache hits, and absent freshness is not invented", async () => {
  const schema = await readFile(new URL("../cloudflare/schema.sql", import.meta.url), "utf8");
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(schema);
  const prepare = (sql, values = []) => ({
    bind(...args) { return prepare(sql, args); },
    async all() { return { results: sqlite.prepare(sql).all(...values).map(row => ({ ...row })) }; },
  });
  const oldCaches = globalThis.caches;
  const stored = new Map();
  globalThis.caches = { default: {
    async match(key) { return stored.get(key.url)?.clone(); },
    async put(key, value) { stored.set(key.url, value.clone()); },
  } };
  const context = { request: new Request("https://todaycommunity.chiment.kr/api/archive?target=dcinside-singularity"),
    env: { DB: { prepare, batch: items => Promise.all(items.map(item => item.all())) } } };
  try {
    const started = Date.now();
    const first = await loadArchive(context);
    assert.equal(first.status, 200);
    const expiry = Number(first.headers.get("x-tc-expires-at"));
    assert.ok(expiry >= started && expiry <= Date.now() + 120_000);
    const second = await loadArchive(context);
    assert.equal(second.headers.get("x-tc-cache"), "hit");
    assert.equal(second.headers.get("x-tc-expires-at"), first.headers.get("x-tc-expires-at"));
    const bypass = await loadArchive({ ...context, request: new Request(context.request, { headers: { "x-tc-refresh": "1" } }) });
    assert.equal(bypass.headers.get("cache-control"), "no-store");
    assert.ok(Number(bypass.headers.get("x-tc-expires-at")) <= Date.now());
  } finally {
    sqlite.close();
    if (oldCaches === undefined) delete globalThis.caches; else globalThis.caches = oldCaches;
  }
});

test("new game briefs use escaped text and no extra fetches on game and mixed pages", async () => {
  for (const path of ["/game-news", "/all"]) {
    const { html } = await page(path);
    assert.equal((html.match(/class="ai-summary-toggle"/g) || []).length, 1);
    assert.match(html, /class="ai-summary-text">소개에 따르면 업무를 자동화했다\. &lt;img/);
    assert.doesNotMatch(html, /class="ai-summary-metadata"|<img src=x/);
    assert.match(html, /class="article-summary-date">발행일 -<\/span>/);
  }
});

test("community vote cells only show the score and the desktop date retains its Korean tooltip", async () => {
  const post = { created_at_basis: "source", created_at: "2026-12-31T15:02:48Z" };
  assert.equal(communityDateLabel(post), "작성일 2027-01-01 00:02 (한국시간)");
  assert.equal(communityDateLabel({ ...post, created_at_precision: "date" }), "작성일 2027-01-01");
  assert.equal(communityDateLabel({ ...post, created_at: "2026-12-13" }), "작성일 2026-12-13");
  assert.equal(communityDateLabel({ ...post, created_at: "2026-12-13T08:12:57" }), null);
  assert.equal(communityDateLabel({ ...post, created_at: "invalid" }), null);
  assert.equal(communityDateLabel({ ...post, created_at_basis: "first_seen" }), null);
  for (const path of ["/", "/agent-stack", "/munich"]) {
    const { html } = await page(path, { "x-test-source-clock": "1" });
    assert.match(html, /class="board-cell cell-date numeric-cell" role="cell" title="작성일 2026-10-19 07:00 \(한국시간\)">/);
    assert.match(html, /class="board-cell cell-upvotes numeric-cell" role="cell">-?[0-9,]+<\/span>/);
    assert.doesNotMatch(html, /class="post-clock"/);
    assert.doesNotMatch((await page(path)).html, /class="board-cell cell-date numeric-cell" role="cell" title=/);
  }
});

test("mobile summaries share the verified date and Korean rollover of the date column", async () => {
  for (const path of ["/game-news", "/ai-practice", "/all"]) {
    const { html } = await page(path, { "x-test-source-clock": "1" });
    assert.match(html, /class="article-summary-date">발행일 26\.10\.19<\/span>/);
    assert.doesNotMatch(html, /class="post-clock"/);
    assert.match(html, /class="board-cell cell-date numeric-cell" role="cell">26\.10\.19<\/span>/);
  }
});

test("AI practices expose escaped summaries and distinguish an unknown publication date", async () => {
  const { response, html } = await page("/ai-practice");
  assert.equal(response.status, 200);
  assert.match(html, /AI 실전 사례 모음/);
  assert.match(html, /class="ai-summary-toggle"/);
  assert.match(html, /class="ai-summary-label">요약<\/span>/);
  assert.match(html, /class="subject-preview-desktop">생활 비서<\/span>/);
  assert.match(html, /class="subject-preview-mobile">비서<\/span>/);
  assert.match(html, /aria-controls="ai-summary-ssr-1"/);
  assert.match(html, /class="ai-summary-row" role="row" id="ai-summary-ssr-1" hidden/);
  assert.match(html, /<dt>소개 원제<\/dt>/);
  assert.match(html, /class="article-summary-date">발행일 -<\/span>/);
  assert.match(html, /<p class="ai-summary-text">/);
  assert.doesNotMatch(html, /<ul class="ai-summary-text">/);
  assert.match(html, /class="board-cell cell-date numeric-cell" role="cell">-<\/span>/);
  assert.doesNotMatch(html, /<dt>(확인 범위|자료 유형|원문 발행|처음 수집|출처|말머리)<\/dt>/);
  assert.match(html, /Original &lt;script&gt;unsafe\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>unsafe|<img src=x/);
  assert.equal(bootstrap(html).payload.posts[0].original_title, 'Original <script>unsafe()</script>');
});

test("AI SSR preserves code placeholders while escaping markup and bootstrap script endings", async () => {
  const { html } = await page("/ai-practice", { "x-test-ai-literal-markup": "1" });
  assert.ok(html.includes("h_&lt;hex10&gt;"));
  assert.ok(html.includes('&lt;/script&gt;&lt;script id=&quot;ai-summary-injected&quot;&gt;bad()&lt;/script&gt;'));
  assert.ok(html.includes('<dd>&lt;img src=x onerror=&quot;bad()&quot;&gt; h_&lt;hex10&gt;</dd>'));
  assert.ok(html.includes('&lt;svg onload=&quot;bad()&quot;&gt;'));
  assert.ok(html.includes('&lt;b&gt;프로젝트 운영&lt;/b&gt;'));
  assert.ok(html.includes('title="h_&lt;hex10&gt; &quot; onmouseover=&quot;bad() &lt;script&gt;bad()&lt;/script&gt;"'));
  assert.doesNotMatch(html, /<hex10>|<script id="ai-summary-injected"|<script>bad\(\)|<img src=x|<svg onload=/);
  const bootstrapText = html.match(/<script id="archive-bootstrap" type="application\/json">([\s\S]*?)<\/script>/)[1];
  assert.doesNotMatch(bootstrapText, /[<>&]/, "bootstrap cannot create a closing script tag");
  const stored = bootstrap(html).payload.posts[0];
  for (const [field, value] of Object.entries(literalAiPost)) assert.equal(stored[field], value, field);
});
