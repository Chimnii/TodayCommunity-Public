import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ARCHIVE_PATHS } from "../dashboard/archive-routes.js";

async function readOptionalFile(url) {
  try {
    return await readFile(url, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

const [publicHtml, aboutHtml, privacyHtml, adsTxt, robots, sitemap, textSitemap, syncScript] =
  await Promise.all([
    readFile(new URL("../dashboard/index.html", import.meta.url), "utf8"),
    readFile(new URL("../dashboard/about.html", import.meta.url), "utf8"),
    readFile(new URL("../dashboard/privacy.html", import.meta.url), "utf8"),
    readFile(new URL("../dashboard/ads.txt", import.meta.url), "utf8"),
    readFile(new URL("../dashboard/robots.txt", import.meta.url), "utf8"),
    readFile(new URL("../dashboard/sitemap.xml", import.meta.url), "utf8"),
    readFile(new URL("../dashboard/sitemap.txt", import.meta.url), "utf8"),
    readOptionalFile(new URL("../scripts/sync_public_mirror.ps1", import.meta.url)),
  ]);

test("declares one canonical URL for each public page", () => {
  assert.match(
    publicHtml,
    /<link rel="canonical" href="https:\/\/todaycommunity\.chimnii\.kr\/" \/>/u,
  );
  assert.match(
    aboutHtml,
    /<link rel="canonical" href="https:\/\/todaycommunity\.chimnii\.kr\/about" \/>/u,
  );
  assert.match(
    privacyHtml,
    /<link rel="canonical" href="https:\/\/todaycommunity\.chimnii\.kr\/privacy" \/>/u,
  );
});

test("describes the public root as the TodayCommunity website", () => {
  const structuredDataMatch = publicHtml.match(
    /<script type="application\/ld\+json">\s*([\s\S]*?)\s*<\/script>/u,
  );
  assert.ok(structuredDataMatch);

  const structuredData = JSON.parse(structuredDataMatch[1]);
  assert.equal(structuredData["@context"], "https://schema.org");
  assert.equal(structuredData["@type"], "WebSite");
  assert.equal(structuredData.name, "오늘의 커뮤니티");
  assert.deepEqual(structuredData.alternateName, ["오늘의커뮤니티", "TodayCommunity"]);
  assert.equal(structuredData.url, "https://todaycommunity.chimnii.kr/");
});

test("publishes AdSense ownership data without loading the ad runtime", () => {
  assert.match(
    publicHtml,
    /<meta name="google-adsense-account" content="ca-pub-2749794433076203" \/>/u,
  );
  assert.doesNotMatch(publicHtml, /pagead2\.googlesyndication\.com|adsbygoogle/u);
  assert.equal(
    adsTxt.trim(),
    "google.com, pub-2749794433076203, DIRECT, f08c47fec0942fa0",
  );
});

test("preserves Search Console ownership tags across URL prefix migrations", () => {
  assert.match(publicHtml, /<meta name="google-site-verification" content="foj1_MUTde4Hu6R11MgGRzhysctQtoijoKgqm_Jv2JA" \/>/u);
  assert.match(publicHtml, /<meta name="google-site-verification" content="eVDXIJaizDEdVuAlZb2sprrFK4S63cDZnj_c7dwf6AU" \/>/u);
  assert.match(publicHtml, /<meta name="google-site-verification" content="1LMCEozzilz73Txo9jrSCehsZPm-4gK5DDnJGUTATyk" \/>/u);
});

test("allows public crawling and advertises the sitemap", () => {
  assert.match(robots, /^User-agent: \*\r?$/mu);
  assert.match(robots, /^Allow: \/\r?$/mu);
  assert.doesNotMatch(robots, /^Disallow: \/\r?$/mu);
  assert.match(
    robots,
    /^Sitemap: https:\/\/todaycommunity\.chimnii\.kr\/sitemap\.xml\r?$/mu,
  );
});

test("lists canonical public archives and information pages without private or filter URLs", () => {
  assert.doesNotMatch(aboutHtml, /dcinside-zeus-pride|제우스/);
  const locations = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/gu)].map((match) => match[1]);
  assert.deepEqual(locations, [
    "https://todaycommunity.chimnii.kr/",
    "https://todaycommunity.chimnii.kr/agent-stack",
    "https://todaycommunity.chimnii.kr/munich",
    "https://todaycommunity.chimnii.kr/game-news",
    "https://todaycommunity.chimnii.kr/ai-practice",
    "https://todaycommunity.chimnii.kr/all",
    "https://todaycommunity.chimnii.kr/about",
    "https://todaycommunity.chimnii.kr/privacy",
  ]);
  for (const path of Object.values(ARCHIVE_PATHS).filter(path => path !== "/favorites")) {
    assert.ok(aboutHtml.includes(`href="${path}"`));
  }
  for (const location of locations) {
    assert.doesNotMatch(location, /[&]|favorites|\/admin|\/owner|\/api|cursor=|search=/u);
  }
});

test("keeps the alternative text sitemap identical to the XML canonical URL set", () => {
  const xmlLocations = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/gu)].map((match) => match[1]);
  assert.deepEqual(textSitemap.trimEnd().split(/\r?\n/u), xmlLocations);
  assert.equal(new Set(xmlLocations).size, xmlLocations.length);
  assert.doesNotMatch(textSitemap, /\uFEFF|[<>]/u);
});

test("exports search discovery files through the public mirror", () => {
  if (syncScript !== null) {
    assert.match(syncScript, /"dashboard\/ads\.txt"/u);
    assert.match(syncScript, /"dashboard\/robots\.txt"/u);
    assert.match(syncScript, /"dashboard\/sitemap\.xml"/u);
    assert.equal([...syncScript.matchAll(/"dashboard\/sitemap\.txt"/gu)].length, 2);
    assert.match(syncScript, /"dashboard\/favicon\.ico"/u);
    assert.match(syncScript, /"dashboard\/404\.html"/u);
    assert.equal([...syncScript.matchAll(/"dashboard\/archive-routes\.js"/gu)].length, 2);
  }
});

test("routes only public documents, the API, and XML sitemap through Pages Functions", async () => {
  const { include, exclude } = JSON.parse(await readFile(new URL("../dashboard/_routes.json", import.meta.url), "utf8"));
  const archivePaths = Object.values(ARCHIVE_PATHS);
  const trailingSlashPaths = archivePaths.filter(path => path !== "/").map(path => `${path}/`);
  assert.deepEqual(include.slice().sort(), [...archivePaths, ...trailingSlashPaths, "/about", "/about/", "/privacy", "/privacy/", "/api/*", "/sitemap.xml"].sort());
  assert.deepEqual(exclude, []);
});

test("default favicon is an ICO containing the approved PNG, not an HTML fallback", async () => {
  const icon = await readFile(new URL("../dashboard/favicon.ico", import.meta.url));
  const png = await readFile(new URL("../dashboard/favicon.png", import.meta.url));
  assert.equal(icon.readUInt16LE(0), 0);
  assert.equal(icon.readUInt16LE(2), 1);
  assert.equal(icon.readUInt16LE(4), 1);
  assert.equal(icon[6], png.readUInt32BE(16));
  assert.equal(icon[7], png.readUInt32BE(20));
  const size = icon.readUInt32LE(14);
  const offset = icon.readUInt32LE(18);
  assert.deepEqual(icon.subarray(offset, offset + size), png);
});

test("sitemap diagnostics preserve asset body, cache headers, and conditional responses", async () => {
  const { onRequest } = await import("../functions/sitemap.xml.js");
  const routes = JSON.parse(await readFile(new URL("../dashboard/_routes.json", import.meta.url), "utf8"));
  assert.ok(routes.include.includes("/sitemap.xml"));
  for (const [method, status, body] of [["GET", 200, sitemap], ["HEAD", 200, null], ["GET", 304, null]]) {
    const request = new Request("https://todaycommunity.chimnii.kr/sitemap.xml", {
      method,
      headers: status === 304 ? { "If-None-Match": '"sitemap-version"' } : {},
    });
    const asset = new Response(body, { status, headers: { "Content-Type": "application/xml", ETag: '"sitemap-version"' } });
    let calls = 0;
    const response = await onRequest({ request, env: { ASSETS: { fetch(received) {
      calls += 1;
      assert.equal(received, request);
      return Promise.resolve(asset);
    } } } });
    assert.equal(calls, 1);
    assert.equal(response, asset);
    assert.equal(await response.text(), body ?? "");
  }
});
