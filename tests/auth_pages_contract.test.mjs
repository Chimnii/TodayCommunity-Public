import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const [
  publicHtml,
  publicApp,
  publicCss,
  adminHtml,
  adminApp,
  ownerHtml,
  ownerApp,
  headers,
  authLibrary,
  authRoute,
  syncScript,
  migration,
] = await Promise.all([
  readFile(new URL("../dashboard/index.html", import.meta.url), "utf8"),
  readFile(new URL("../dashboard/app.js", import.meta.url), "utf8"),
  readFile(new URL("../dashboard/styles.css", import.meta.url), "utf8"),
  readFile(new URL("../dashboard/admin/index.html", import.meta.url), "utf8"),
  readFile(new URL("../dashboard/admin/admin.js", import.meta.url), "utf8"),
  readFile(new URL("../dashboard/owner/index.html", import.meta.url), "utf8"),
  readFile(new URL("../dashboard/owner/owner.js", import.meta.url), "utf8"),
  readFile(new URL("../dashboard/_headers", import.meta.url), "utf8"),
  readFile(new URL("../functions/api/_auth.js", import.meta.url), "utf8"),
  readFile(new URL("../functions/api/auth/[[path]].js", import.meta.url), "utf8"),
  readFile(new URL("../scripts/sync_public_mirror.ps1", import.meta.url), "utf8").catch((error) => {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }),
  readFile(new URL("../cloudflare/migrations/007_owner_auth.sql", import.meta.url), "utf8"),
]);

test("keeps authentication entry points off the public page", () => {
  assert.match(publicHtml, /<body data-auth-state="guest">/u);
  assert.doesNotMatch(publicHtml, /href="\/admin\/?"/u);
  assert.doesNotMatch(publicHtml, />\s*(?:로그인|관리자)\s*</u);
});

test("gates existing owner controls with guest, authenticated, and admin state", () => {
  assert.match(publicApp, /\["authenticated", "admin"\]\.includes/u);
  assert.match(publicApp, /document\.body\.dataset\.authState = authentication/u);
  assert.match(publicApp, /elements\.gameNewsTools\.hidden = state\.target !== "game-news" \|\| !canUseFeedback/u);
  assert.match(publicApp, /state\.target === "game-news" && state\.feedbackSession\?\.capabilities\?\.rate/u);
  assert.match(publicApp, /state\.target !== "game-news" \|\| !isGameNewsPost\(post\) \|\| !state\.feedbackSession\?\.capabilities\?\.rate/u);
  assert.match(
    publicCss,
    /body\[data-content-kind="article"\]\[data-auth-state="guest"\] \.cell-feedback\s*\{[^}]*display:\s*none/su
  );
  assert.match(publicCss, /\.game-news-tools\[hidden\]\s*\{[^}]*display:\s*none/su);
});

test("serves a password-only admin manager at the unlinked admin route", () => {
  const loginPanel = /<section class="login-panel" id="login-panel"[\s\S]*?<\/section>/u
    .exec(adminHtml)?.[0];
  assert.ok(loginPanel);
  assert.match(adminHtml, /id="login-form"/u);
  assert.match(adminHtml, /id="admin-password"[^>]*type="password"/su);
  assert.doesNotMatch(adminHtml, /(?:name|id)="(?:user|username|email)"/iu);
  assert.match(loginPanel, /href="\/">돌아가기<\/a>/u);
  assert.match(loginPanel, /placeholder="비밀번호"/u);
  assert.doesNotMatch(loginPanel, /<h[1-6]|TodayCommunity|시크릿 링크|공개 페이지/u);
  assert.doesNotMatch(adminHtml, /class="admin-header"/u);
  assert.match(adminHtml, /id="management-panel"[^>]*hidden/u);
  assert.match(adminHtml, /id="create-form"/u);
  assert.match(adminHtml, /id="link-list"/u);
  assert.match(adminApp, /\/api\/auth\/admin\/login/u);
  assert.match(adminApp, /\/api\/auth\/admin\/links\/revoke/u);
  assert.match(adminApp, /X-TodayCommunity-Auth/u);
  assert.doesNotMatch(`${adminHtml}\n${adminApp}`, /google|oauth|openid/iu);
});

test("exchanges secret-link fragments without exposing admin management", () => {
  assert.match(ownerApp, /window\.location\.hash/u);
  assert.match(ownerApp, /window\.location\.search/u);
  assert.match(ownerApp, /window\.history\.replaceState\(null, "", "\/owner\/"\)/u);
  assert.match(ownerApp, /\/api\/auth\/secret\/exchange/u);
  assert.match(ownerApp, /const DEFAULT_DESTINATION = "\/all"/u);
  assert.match(ownerApp, /destination\.origin !== window\.location\.origin/u);
  assert.match(ownerApp, /destination\.pathname !== DEFAULT_DESTINATION/u);
  assert.match(ownerApp, /destination\.search \|\| destination\.hash/u);
  assert.match(ownerApp, /window\.location\.replace\(destination\)/u);
  assert.ok(
    ownerApp.indexOf("window.history.replaceState") < ownerApp.indexOf("fetch("),
    "The fragment credential must be removed before the network request."
  );
  assert.doesNotMatch(`${ownerHtml}\n${ownerApp}`, /\/admin/u);
  assert.doesNotMatch(ownerApp, /localStorage|sessionStorage/u);
});

async function openSecretLink(href) {
  const url = new URL(href);
  const events = [];
  const status = { dataset: {} };
  await runInNewContext(ownerApp.replace(/void exchangeToken\(\);\s*$/, "exchangeToken();"), {
    URL,
    URLSearchParams,
    document: { querySelector: () => status },
    window: {
      location: {
        hostname: url.hostname, origin: url.origin, search: url.search, hash: url.hash,
        replace: destination => events.push({ action: "navigate", destination }),
      },
      history: { replaceState: (_state, _title, path) => events.push({ action: "clear", path }) },
    },
    async fetch(path, options) {
      events.push({ action: "exchange", path, token: JSON.parse(options.body).token });
      return { ok: true, json: async () => ({ state: "authenticated" }) };
    },
  });
  return { events, status };
}

test("an old secret link navigates with the token in the fragment before exchanging on the new host", async () => {
  const token = "A".repeat(43);
  const source = `https://todaycommunity.pages.dev/owner/?next=/?target=all#token=${token}`;
  const destination = `https://todaycommunity.chiment.kr/owner/?next=%2Fall#token=${token}`;
  assert.deepEqual((await openSecretLink(source)).events, [{ action: "navigate", destination }]);
  assert.deepEqual((await openSecretLink(destination)).events, [
    { action: "clear", path: "/owner/" },
    { action: "exchange", path: "/api/auth/secret/exchange", token },
    { action: "navigate", destination: "/all" },
  ]);
});

test("preview and local links exchange on their current host and invalid tokens stay on the owner page", async () => {
  const token = "B".repeat(43);
  for (const origin of ["https://preview.todaycommunity.pages.dev", "http://localhost:8788", "http://127.0.0.1:8788"]) {
    const { events } = await openSecretLink(`${origin}/owner/?next=https://example.com#token=${token}`);
    assert.deepEqual(events, [
      { action: "clear", path: "/owner/" },
      { action: "exchange", path: "/api/auth/secret/exchange", token },
      { action: "navigate", destination: "/all" },
    ]);
  }
  const invalid = await openSecretLink("https://todaycommunity.pages.dev/owner/?next=/all#token=invalid");
  assert.deepEqual(invalid.events, [{ action: "clear", path: "/owner/" }]);
  assert.equal(invalid.status.dataset.kind, "error");
});

test("uses signed HttpOnly sessions and stores only hashed link credentials", () => {
  assert.match(authLibrary, /__Host-tc_authenticated/u);
  assert.match(authLibrary, /__Host-tc_admin/u);
  assert.match(authLibrary, /HttpOnly; Secure; SameSite=Strict/u);
  assert.match(authLibrary, /PBKDF2/u);
  assert.match(authLibrary, /HMAC/u);
  assert.match(authRoute, /hashSecretLinkToken\(rawToken\)/u);
  assert.match(authRoute, /secretUrl\.searchParams\.set\("next", "\/all"\)/u);
  assert.match(authRoute, /secretUrl\.hash = `token=/u);
  assert.doesNotMatch(migration, /raw_token|password/u);
  assert.match(migration, /token_hash TEXT NOT NULL UNIQUE/u);
});

test("ships no-store and no-referrer policies", () => {
  assert.match(headers, /\/admin\/\*[\s\S]*Cache-Control: private, no-store/u);
  assert.match(headers, /\/owner\/\*[\s\S]*Referrer-Policy: no-referrer/u);
  assert.match(headers, /X-Robots-Tag: noindex, nofollow/u);
  assert.match(headers, /frame-ancestors 'none'/u);
});

test(
  "keeps authentication assets in the private public-mirror allowlist",
  { skip: syncScript === null ? "The public snapshot does not ship the private mirror script." : false },
  () => {
    assert.match(syncScript, /dashboard\/_headers/u);
    assert.match(syncScript, /dashboard\/(?:admin\|owner|\(\?:admin\|owner\))/u);
  }
);
