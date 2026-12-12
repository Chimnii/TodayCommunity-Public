import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const [script, html, css] = await Promise.all([
  readFile(new URL("../dashboard/admin/admin.js", import.meta.url), "utf8"),
  readFile(new URL("../dashboard/admin/index.html", import.meta.url), "utf8"),
  readFile(new URL("../dashboard/admin/styles.css", import.meta.url), "utf8"),
]);
const privateContent = "PRIVATE-AI-RULES\n\n원문에 없는 성과는 만들지 않는다. h_<hex10> <script>bad()</script>";
const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
function payload(content = privateContent, revision = 1, changed = true) {
  return { document: { content, revision, hash: "a".repeat(64), updated_at: "2026-11-07T00:00:00Z", max_length: 6000 },
    application: { total_count: 12, manifest_pending_count: 300, pending_count: 7, stale_count: 0, reassessment_count: 0, preserved_count: 5,
      failed_count: 2, oversized_count: 1, review_count: 1,
      sources: [{ source_key: "ai-practice-hermes", name: "Hermes", total_count: 12, manifest_pending_count: 300, pending_count: 7, failed_count: 2,
        oversized_count: 1, review_count: 1, last_status: "partial", last_attempt_at: "2026-11-07T00:00:00Z",
        backfill: { status: "partial", complete: false,
          cursor_json: '<img src=x onerror="bad()">', scope_json: '{"kind":"archive"}', last_error: "<script>bad()</script>" } }] },
    save: { changed, revision } };
}

function harness() {
  const nodes = new Map();
  class Element {
    constructor(tag = "div") { this.tagName = tag.toUpperCase(); this.children = []; this.value = "";
      this.textContent = ""; this.hidden = false; this.disabled = false; this.dataset = {}; this.events = {}; }
    addEventListener(name, callback) { this.events[name] = callback; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    querySelector() { return new Element("button"); }
    focus() {} select() {}
    set innerHTML(_) { throw new Error("Admin data must not be parsed as HTML"); }
  }
  const document = { createElement: tag => new Element(tag), querySelector(selector) {
    if (!nodes.has(selector)) nodes.set(selector, new Element());
    return nodes.get(selector);
  } };
  const calls = [];
  let handler = async () => response(payload());
  let eventNumber = 0;
  const context = vm.createContext({ document, window: { document }, console, Response,
    crypto: { randomUUID: () => `test-uuid-${String(++eventNumber).padStart(16, "0")}` },
    fetch: async (path, options) => { calls.push({ path, options }); return handler(path, options); } });
  vm.runInContext(script.replace(/void initialize\(\);\s*$/, "")
    + "\nglobalThis.adminTest = { elements, aiRules, showManagement, showLogin, loadAiRules, saveAiRules, loadOperations, initialize };", context);
  return { ...context.adminTest, calls, setFetch: callback => { handler = callback; } };
}
function edit(h, value) { h.elements.aiContent.value = value; h.elements.aiContent.events.input(); }
function textOf(node) { return [node.textContent, ...node.children.map(textOf)].join(" "); }

test("management fetches bounded metrics, suppresses late logout responses and handles expired credentials", async () => {
  const h = harness();
  await h.loadOperations();
  assert.equal(h.calls.length, 0);
  h.showManagement();
  const data = { size_bytes: 320000000, limits: { bytes: 500000000, rows_read: 5000000, rows_written: 100000 },
    usage: { rows_read: 3465, rows_written: 1200, runs: 3 },
    usage_days: [{ utc_day: "2026-12-10", hours: 11, rows_read: 3465, rows_written: 1200, runs: 3,
      jobs: [{ job: "topics", rows_read: 2712, rows_written: 36, runs: 1 }], attributed: false },
      { utc_day: "2026-12-09", hours: 0 }],
    account: [{ utc_day: "2026-12-10", rows_read: 19350, rows_written: 87350, sampled_at: "2026-12-10T14:20:00Z" }],
    dc: [], registration: { entries: 6 },
    ai: [{ source_key: "ai-practice-hermes", name: "Hermes", last_status: "failed", recent: 51,
      retry_ready: 2, retry_held: 49, retry_waiting: 1, retry_truncated: true }],
    as_of: "2026-12-10T14:30:00Z", utc_day: "2026-12-10", lanes: [
      { lane: "game", events: [{ source: "pipeline", status: "success",
        intake: { decisions: 5, included: 3, review: 1, duplicates: 1, evaluated_before: 12, variants: 1 } }] },
      { lane: "ai", events: [{ source: "hermes", status: "failure", intake: { decisions: 2, included: 1,
        listing: "success", listed: 20, bodies: 2, incomplete: 3, held: 4 } }] },
    ] };
  h.setFetch(async (path, options) => {
    assert.equal(path, "/api/operations");
    assert.equal(options.cache, "no-store");
    return response(data);
  });
  await h.loadOperations();
  assert.match(textOf(h.elements.operations), /180\.00 MB/);
  assert.match(textOf(h.elements.operations), /Hermes 실패/);
  assert.match(textOf(h.elements.operations), /계정 전체.*87,350행/);
  assert.match(textOf(h.elements.operations), /11\/24시간.*토픽 분류.*2,712행.*작업별 기록이 일부 없어요/);
  assert.match(textOf(h.elements.operations), /2026-12-09 · 기록 없음/);
  assert.match(textOf(h.elements.operations), /판정 5건 중 선정 3건.*기존 처리 12건/);
  assert.match(textOf(h.elements.operations), /성공 · 20건.*2 \/ 3 \/ 4.*2 \/ 1/);
  assert.match(textOf(h.elements.operations), /재등장 대기/);
  assert.match(textOf(h.elements.operations), /표본으로 표시한 출처/);
  assert.match(textOf(h.elements.operations), /50\+/);
  let release;
  h.setFetch(() => new Promise(resolve => { release = resolve; }));
  const late = h.loadOperations();
  h.showLogin();
  release(response(data));
  await late;
  assert.equal(textOf(h.elements.operations), "");
  h.showManagement();
  h.setFetch(async () => response({}, 401));
  await h.loadOperations();
  assert.equal(h.elements.managementPanel.hidden, true);
});

test("admin can load, edit, save, reload and re-edit one complete AI policy without claiming full application", async () => {
  const h = harness();
  await h.loadAiRules(true);
  assert.equal(h.calls.length, 0);
  h.showManagement();
  await h.loadAiRules(true);
  assert.equal(h.elements.aiContent.value, privateContent);
  assert.equal(h.aiRules.baseRevision, 1);
  assert.match(h.elements.aiApplication.textContent, /기존 판정 보존 5개/);
  assert.match(h.elements.aiApplication.textContent, /신규·미완료 처리 대기 7개/);
  assert.doesNotMatch(h.elements.aiApplication.textContent, /기준 미적용|기준 재평가/);
  assert.match(h.elements.aiApplication.textContent, /등록된 후보 12개 \(중복 제외\).*등록 전 발견 항목 300개 \(중복 가능\)/);
  assert.match(textOf(h.elements.aiSources), /등록 후보 12 \(중복 제외\).*등록 전 발견 300 \(중복 가능\)/);
  edit(h, "  개정 기준\r\n\r\n검증 근거를 확인한다.  ");
  h.setFetch(async (path, options) => {
    assert.equal(path, "/api/ai-practice/rules");
    assert.equal(options.cache, "no-store");
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.headers["X-TodayCommunity-Write"], "1");
    const body = JSON.parse(options.body);
    assert.equal(body.base_revision, 1);
    assert.equal(body.content, "개정 기준\n\n검증 근거를 확인한다.");
    return response(payload(body.content, 2));
  });
  await h.saveAiRules();
  assert.equal(h.aiRules.baseRevision, 2);
  assert.match(h.elements.aiStatus.textContent, /신규·미완료 후보부터 적용하며 기존 글은 유지/);
  assert.doesNotMatch(h.elements.aiStatus.textContent, /전체.*완료/);
  edit(h, "아직 저장하지 않은 내용");
  h.setFetch(async () => response(payload("서버 저장본", 2)));
  await h.loadAiRules(true);
  assert.equal(h.elements.aiContent.value, "서버 저장본");
  edit(h, "저장본을 다시 편집");
  assert.equal(h.elements.aiContent.value, "저장본을 다시 편집");
  assert.equal(h.elements.aiSave.disabled, false);
});

test("an uncertain save retry reuses its event ID while preserving the draft", async () => {
  const h = harness(); h.showManagement(); await h.loadAiRules(true);
  edit(h, "네트워크 재시도 기준");
  h.setFetch(async () => { throw new TypeError("연결이 끊겼습니다."); });
  await h.saveAiRules();
  assert.equal(h.elements.aiContent.value, "네트워크 재시도 기준");
  assert.match(h.elements.aiStatus.textContent, /편집 내용은 유지/);
  edit(h, "  네트워크 재시도 기준  ");
  h.setFetch(async (_, options) => response(payload(JSON.parse(options.body).content, 2)));
  await h.saveAiRules();
  const attempts = h.calls.filter(call => call.options.method === "POST").map(call => JSON.parse(call.options.body));
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].event_id, attempts[1].event_id);
  assert.equal(h.aiRules.attempt, null);
});

test("a conflict and status refresh preserve the draft and its original base version until explicit reload", async () => {
  const h = harness(); h.showManagement(); await h.loadAiRules(true);
  edit(h, "내가 편집 중인 기준");
  h.setFetch(async () => response({ error: "다른 곳에서 기준이 바뀌었습니다." }, 409));
  await h.saveAiRules();
  assert.equal(h.elements.aiContent.value, "내가 편집 중인 기준");
  assert.equal(h.aiRules.baseRevision, 1);
  h.setFetch(async () => response(payload("다른 기기의 저장본", 2)));
  await h.loadAiRules(false);
  assert.equal(h.elements.aiContent.value, "내가 편집 중인 기준");
  assert.equal(h.aiRules.baseRevision, 1);
  assert.match(h.elements.aiStatus.textContent, /새 저장 버전/);
  await h.loadAiRules(true);
  assert.equal(h.elements.aiContent.value, "다른 기기의 저장본");
  assert.equal(h.aiRules.baseRevision, 2);
});

test("logout and expired sessions clear private policy and ignore late responses", async () => {
  const h = harness(); h.showManagement(); await h.loadAiRules(true);
  let release;
  h.setFetch(() => new Promise(resolve => { release = resolve; }));
  const loading = h.loadAiRules(false);
  h.showLogin();
  release(response(payload("late PRIVATE response", 3)));
  await loading;
  assert.equal(h.elements.aiContent.value, "");
  assert.equal(h.elements.aiMeta.children.length, 0);
  assert.equal(h.elements.aiSources.children.length, 0);
  assert.equal(h.elements.managementPanel.hidden, true);
  assert.equal(h.aiRules.document, null);
  h.showManagement();
  h.setFetch(async () => response(payload()));
  await h.loadAiRules(true);
  h.setFetch(async () => response({ error: "관리자 로그인이 필요합니다." }, 401));
  await h.saveAiRules();
  assert.equal(h.elements.aiContent.value, "");
  assert.equal(h.aiRules.active, false);
});

test("secret-link sessions never fetch AI settings and content/diagnostics remain inert text", async () => {
  const h = harness();
  h.setFetch(async () => response({ state: "authenticated", capabilities: { manage_rules: true } }));
  await h.initialize();
  assert.deepEqual(h.calls.map(call => call.path), ["/api/auth/session"]);
  assert.equal(h.elements.managementPanel.hidden, true);
  h.showManagement(); h.setFetch(async () => response(payload())); await h.loadAiRules(true);
  assert.equal(h.elements.aiContent.value, privateContent);
  assert.match(textOf(h.elements.aiSources), /<script>bad\(\)<\/script>/);
  assert.match(textOf(h.elements.aiSources), /<img src=x onerror="bad\(\)">/);
  const walk = node => [node, ...node.children.flatMap(walk)];
  assert.ok(walk(h.elements.aiSources).every(node => !["SCRIPT", "IMG"].includes(node.tagName)));
});

test("same-content save explains no requeue and blank/overlong input is rejected before sending", async () => {
  const h = harness(); h.showManagement(); await h.loadAiRules(true);
  for (const invalid of [" \n ", "가".repeat(6001)]) {
    edit(h, invalid); const count = h.calls.length; await h.saveAiRules();
    assert.equal(h.calls.length, count);
    assert.match(h.elements.aiStatus.textContent, /1–6,000자/);
  }
  edit(h, privateContent);
  h.setFetch(async () => response(payload(privateContent, 1, false)));
  await h.saveAiRules();
  assert.match(h.elements.aiStatus.textContent, /기존 글도 그대로 유지합니다/);
});

test("admin editor is empty in shipped HTML and supplies native controls and mobile layout", () => {
  assert.match(html, /<textarea[^>]+id="ai-rules-content"[^>]+maxlength="6000"[^>]+aria-describedby="[^"]+"[^>]*><\/textarea>/);
  assert.match(html, /<label for="ai-rules-content">선정기준 전문<\/label>/);
  assert.match(html, /id="ai-rules-status"[^>]+role="status"[^>]+aria-live="polite"/);
  assert.match(html, /id="ai-rules-save" type="submit"/);
  assert.match(html, /기존 글은 전체 재평가하거나 다시 작성하지 않으며/);
  assert.doesNotMatch(script, /localStorage|sessionStorage|innerHTML|selection_policy\.md/);
  assert.match(css, /\.ai-source-list\s*\{\s*grid-template-columns:\s*1fr/);
  assert.match(css, /textarea:focus/);
});
