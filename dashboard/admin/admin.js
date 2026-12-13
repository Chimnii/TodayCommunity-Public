const elements = {
  loginPanel: document.querySelector("#login-panel"),
  loginForm: document.querySelector("#login-form"),
  password: document.querySelector("#admin-password"),
  loginStatus: document.querySelector("#login-status"),
  managementPanel: document.querySelector("#management-panel"),
  logoutButton: document.querySelector("#logout-button"),
  createForm: document.querySelector("#create-form"),
  linkLabel: document.querySelector("#link-label"),
  linkExpiry: document.querySelector("#link-expiry"),
  createStatus: document.querySelector("#create-status"),
  secretResult: document.querySelector("#secret-result"),
  secretUrl: document.querySelector("#secret-url"),
  copyButton: document.querySelector("#copy-button"),
  refreshButton: document.querySelector("#refresh-button"),
  linksStatus: document.querySelector("#links-status"),
  linkList: document.querySelector("#link-list"),
  operations: document.querySelector("#operations-report"),
  operationsRefresh: document.querySelector("#operations-refresh"),
  operationsStatus: document.querySelector("#operations-status"),
  aiForm: document.querySelector("#ai-rules-form"),
  aiContent: document.querySelector("#ai-rules-content"),
  aiCount: document.querySelector("#ai-rules-count"),
  aiSave: document.querySelector("#ai-rules-save"),
  aiReload: document.querySelector("#ai-rules-reload"),
  aiRefresh: document.querySelector("#ai-status-refresh"),
  aiStatus: document.querySelector("#ai-rules-status"),
  aiMeta: document.querySelector("#ai-policy-meta"),
  aiApplication: document.querySelector("#ai-application-summary"),
  aiSources: document.querySelector("#ai-source-list"),
};
const aiRules = { active: false, epoch: 0, document: null, baseline: "", baseRevision: 0,
  busy: false, editVersion: 0, attempt: null };

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function setStatus(element, message = "", kind = "") {
  element.textContent = message;
  if (kind) {
    element.dataset.kind = kind;
  } else {
    delete element.dataset.kind;
  }
}

async function requestJson(path, { method = "GET", body, write = false, documentOnly = false } = {}) {
  const headers = { Accept: "application/json" };
  if (documentOnly) headers["X-TodayCommunity-Document"] = "1";
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    headers["X-TodayCommunity-Auth"] = "1";
  }
  if (write) headers["X-TodayCommunity-Write"] = "1";
  const response = await fetch(path, {
    method,
    cache: "no-store",
    credentials: "same-origin",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    // The response status still provides a useful generic failure below.
  }
  if (!response.ok) {
    throw new ApiError(
      response.status,
      typeof payload?.error === "string" ? payload.error : "요청을 처리하지 못했습니다."
    );
  }
  return payload;
}

function showLogin(message = "") {
  clearAiRules();
  elements.operations.replaceChildren();
  elements.operationsRefresh.disabled = false;
  setStatus(elements.operationsStatus);
  elements.linkList.replaceChildren();
  elements.secretUrl.value = "";
  setStatus(elements.linksStatus);
  setStatus(elements.createStatus);
  elements.loginPanel.hidden = false;
  elements.managementPanel.hidden = true;
  elements.secretResult.hidden = true;
  setStatus(elements.loginStatus, message, message ? "error" : "");
}

function showManagement() {
  aiRules.active = true;
  elements.loginPanel.hidden = true;
  elements.managementPanel.hidden = false;
  setStatus(elements.loginStatus);
}

function formatDate(value) {
  if (!value) {
    return "없음";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "알 수 없음";
  }
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function createMeta(text) {
  const item = document.createElement("span");
  item.textContent = text;
  return item;
}

function clearAiRules() {
  Object.assign(aiRules, { active: false, epoch: aiRules.epoch + 1, document: null,
    baseline: "", baseRevision: 0, busy: false, editVersion: 0, attempt: null });
  elements.aiContent.value = "";
  elements.aiMeta.replaceChildren();
  elements.aiSources.replaceChildren();
  elements.aiApplication.textContent = "관리자 인증 후 상태를 불러옵니다.";
  setStatus(elements.aiStatus);
  updateAiControls();
}

function updateAiControls() {
  const ready = aiRules.active && aiRules.document && !aiRules.busy;
  elements.aiContent.disabled = !ready;
  elements.aiSave.disabled = !ready;
  elements.aiReload.disabled = !aiRules.active || aiRules.busy;
  elements.aiRefresh.disabled = !aiRules.active || aiRules.busy;
  elements.aiCount.textContent = `${elements.aiContent.value.length.toLocaleString("ko-KR")} / 6,000자`;
}

function renderAiApplication(payload) {
  const policyDocument = payload.document;
  aiRules.document = policyDocument;
  elements.aiMeta.replaceChildren();
  for (const [label, value] of [["저장 버전", policyDocument.revision], ["마지막 기준 변경", formatDate(policyDocument.updated_at)], ["기준 해시", policyDocument.hash]]) {
    const term = document.createElement("dt");
    const description = document.createElement("dd");
    term.textContent = label;
    description.textContent = String(value);
    elements.aiMeta.append(term, description);
  }
  const application = payload.application || {};
  if (!payload.application) {
    elements.aiSources.replaceChildren();
    elements.aiApplication.textContent = "최근 대기열은 운영 현황에서 볼 수 있습니다. 전체 후보 집계를 누르면 보존된 과거 기록까지 읽습니다.";
    return;
  }
  elements.aiApplication.textContent = `등록된 후보 ${application.total_count || 0}개 (중복 제외) · 등록 전 발견 항목 ${application.manifest_pending_count || 0}개 (중복 가능) · 기존 판정 보존 ${application.preserved_count || 0}개 · 신규·미완료 처리 대기 ${application.pending_count || 0}개 · 실패·재시도 ${application.failed_count || 0}개 · 크기 초과 ${application.oversized_count || 0}개 · 검토 ${application.review_count || 0}개`;
  elements.aiApplication.textContent += ` · 발견 항목 중 등록 중지 ${application.paused_count || 0}개 · 대기 중 과거 미시도 ${application.historical_count || 0}개`;
  elements.aiSources.replaceChildren();
  const labels = { ok: "정상", success: "정상", processed: "처리됨", pending: "대기", retry: "재시도",
    failed: "실패", partial: "일부 처리", blocked: "접근 차단", not_started: "시작 전", complete: "범위 완료", running: "진행 중" };
  for (const source of application.sources || []) {
    const card = document.createElement("article");
    card.className = "ai-source-card";
    const title = document.createElement("h4");
    title.textContent = source.name || source.source_key;
    card.append(title);
    const backfill = source.backfill || {};
    for (const text of [
      `등록 후보 ${source.total_count || 0} (중복 제외) · 등록 전 발견 ${source.manifest_pending_count || 0} (중복 가능)`,
      `대기 ${source.pending_count || 0} · 실패·재시도 ${source.failed_count || 0} · 크기 초과 ${source.oversized_count || 0} · 검토 ${source.review_count || 0}`,
      `최근 수집 ${labels[source.last_status] || source.last_status || "시작 전"} · ${formatDate(source.last_attempt_at)}`,
      `과거 미시도 ${source.historical_count || 0} · 등록 중지 ${source.paused_count || 0} · 과거 탐색 중지 전 ${backfill.complete ? "기록 범위 완료" : labels[backfill.status] || backfill.status || "시작 전"}`,
      backfill.last_error ? `탐색 오류: ${backfill.last_error}` : "",
    ]) {
      if (!text) continue;
      const paragraph = document.createElement("p");
      paragraph.textContent = text;
      card.append(paragraph);
    }
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "기록된 탐색 범위·재개 위치";
    const cursor = document.createElement("pre");
    cursor.textContent = `범위: ${backfill.scope_json || "기록 없음"}\n재개 위치: ${backfill.cursor_json || "기록 없음"}\n최근 탐색: ${formatDate(backfill.last_discovered_at)}`;
    details.append(summary, cursor);
    card.append(details);
    elements.aiSources.append(card);
  }
}

function adoptAiDocument(document) {
  elements.aiContent.value = String(document.content || "");
  aiRules.baseline = elements.aiContent.value;
  aiRules.baseRevision = document.revision;
  aiRules.attempt = null;
}

async function loadAiRules(replaceDraft = false) {
  if (!aiRules.active || aiRules.busy) return;
  aiRules.busy = true;
  const epoch = aiRules.epoch;
  const editVersion = aiRules.editVersion;
  const wasClean = elements.aiContent.value === aiRules.baseline;
  updateAiControls();
  setStatus(elements.aiStatus, "선정기준과 적용 상태를 불러오는 중입니다.");
  try {
    const payload = await requestJson("/api/ai-practice/rules", { documentOnly: replaceDraft });
    if (!aiRules.active || epoch !== aiRules.epoch) return;
    renderAiApplication(payload);
    if (editVersion === aiRules.editVersion && (replaceDraft || wasClean)) adoptAiDocument(payload.document);
    setStatus(elements.aiStatus, aiRules.baseRevision !== payload.document.revision
      ? "새 저장 버전이 있습니다. 편집 내용을 보관한 뒤 저장본을 불러와 주세요."
      : payload.application ? "저장된 기준과 전체 집계를 불러왔습니다." : "저장된 기준을 불러왔습니다.");
  } catch (error) {
    if (epoch !== aiRules.epoch) return;
    if (error instanceof ApiError && error.status === 401) { showLogin("관리자 세션이 만료되었습니다. 다시 로그인해 주세요."); return; }
    setStatus(elements.aiStatus, error.message, "error");
  } finally {
    if (epoch === aiRules.epoch) { aiRules.busy = false; updateAiControls(); }
  }
}

async function saveAiRules() {
  if (!aiRules.active || !aiRules.document || aiRules.busy) return;
  const content = elements.aiContent.value.replace(/\r\n?/gu, "\n").trim();
  if (!content || content.length > 6000) { setStatus(elements.aiStatus, "선정기준을 1–6,000자로 입력해 주세요.", "error"); return; }
  if (!aiRules.attempt || aiRules.attempt.content !== content || aiRules.attempt.base_revision !== aiRules.baseRevision) {
    aiRules.attempt = { content, base_revision: aiRules.baseRevision, event_id: crypto.randomUUID() };
  }
  aiRules.busy = true;
  const epoch = aiRules.epoch;
  updateAiControls();
  setStatus(elements.aiStatus, "선정기준을 저장하는 중입니다.");
  try {
    const payload = await requestJson("/api/ai-practice/rules", { method: "POST", body: aiRules.attempt, write: true, documentOnly: true });
    if (!aiRules.active || epoch !== aiRules.epoch) return;
    renderAiApplication(payload);
    adoptAiDocument(payload.document);
    setStatus(elements.aiStatus, payload.save?.revision !== payload.document.revision
      ? "저장은 확인됐고, 이후 변경된 최신 저장본을 불러왔습니다."
      : payload.save?.changed ? "선정기준을 저장했습니다. 다음 신규·미완료 후보부터 적용하며 기존 글은 유지합니다."
      : "내용이 같아 기준 버전을 유지했습니다. 기존 글도 그대로 유지합니다.", "success");
  } catch (error) {
    if (epoch !== aiRules.epoch) return;
    if (error instanceof ApiError && error.status === 401) { showLogin("관리자 세션이 만료되었습니다. 다시 로그인해 주세요."); return; }
    if (error instanceof ApiError && error.status === 409) aiRules.attempt = null;
    setStatus(elements.aiStatus, `${error.message} 편집 내용은 유지됩니다.`, "error");
  } finally {
    if (epoch === aiRules.epoch) { aiRules.busy = false; updateAiControls(); }
  }
}

const laneNames = { dc: "디시 최신", fm: "뮌헨", finalize: "디시 최종 검사", curation: "디시 선별", game: "게임소식", ai: "AI 실전" };
const sourceNames = { "dcinside-singularity": "특갤", "dcinside-ai-utilize": "에활갤",
  "fmkorea-bayern-board": "바이에른 게시판", "fmkorea-best-bayern-search": "포텐 바이에른",
  "fmkorea-best-munich-search": "포텐 뮌헨", inven: "인벤", gameinsight: "게임인사이트",
  thisisgame: "디스이즈게임", gamemeca: "게임메카" };
const healthNames = { success: "성공", partial: "일부 처리", critical: "점검 필요", failure: "실패",
  failed: "실패", deferred: "보류", ok: "성공", blocked: "차단", not_due: "시간 대기" };
const number = value => Number(value).toLocaleString("ko-KR");
const bounded = (value, max) => value > max ? `${max}+` : number(value);
const mb = bytes => `${(bytes / 1e6).toFixed(2)} MB`;
const percent = (n, limit) => `${number(n)}행 (${(100 * n / limit).toFixed(1)}%)`;

function opsElement(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function opsTable(labels, data) {
  const table = opsElement("table", "", "ops-table");
  const head = opsElement("thead");
  const tr = opsElement("tr");
  for (const label of labels) tr.append(opsElement("th", label));
  head.append(tr);
  const body = opsElement("tbody");
  for (const row of data) {
    const line = opsElement("tr");
    for (const [index, text] of row.entries()) {
      const cell = opsElement(index ? "td" : "th", String(text));
      cell.dataset.label = labels[index];
      line.append(cell);
    }
    body.append(line);
  }
  table.append(head, body);
  return table;
}

function curationTimes(report) {
  const rows = report.dc.filter(row => row.queue);
  if (!rows.length) return null;
  const detail = opsElement("details", "", "ops-curation");
  const sampled = rows.some(row => row.queue.sampled);
  const total = key => number(rows.reduce((sum, row) => sum + row.queue[key], 0));
  const waits = rows.map(({ source_key, queue }) => {
    const minutes = Math.max(0, Math.floor((Date.parse(report.as_of) - Date.parse(queue.oldest_at)) / 60000));
    const age = !Number.isFinite(minutes) ? "—" : minutes < 1 ? "1분 미만" : minutes < 60
      ? `${minutes}분` : `${number(Math.floor(minutes / 60))}시간 ${minutes % 60}분`;
    return [sourceNames[source_key] || source_key, number(queue.ready), age, number(queue.delayed),
      queue.next_at ? formatDate(queue.next_at) : "—"];
  });
  detail.append(opsElement("summary", `선별 대기${sampled ? " 표본" : ""} · 시간 조건 충족 ${total("ready")}건 · 시각 대기 ${total("delayed")}건`),
    opsTable(["출처", "시간 조건 충족", "최장 대기", "시각 대기", "다음 대기 해제"], waits),
    opsElement("p", "최장 대기는 현재 단계의 처리 가능 시각부터 잽니다. 실제 처리는 수집 주기와 출처별 접근 제한에 따라 더 걸릴 수 있어요."));
  if (sampled) detail.append(opsElement("p", "갤러리별로 각 단계에서 최대 501건만 확인했습니다. 건수와 시각은 이 표본 기준입니다."));
  if (rows.some(row => row.queue.unknown)) detail.append(opsElement("p",
    `처리 가능 시각을 확인할 수 없는 ${total("unknown")}건은 시간별 집계에서 제외했습니다.`, "ops-warning"));
  return detail;
}

function usageHistory(days, limits) {
  const detail = opsElement("details");
  detail.append(opsElement("summary", "최근 8일 수집 사용량 · 일별·작업별"),
    opsElement("p", "UTC 날짜를 열면 쓰기가 많은 작업부터 볼 수 있어요. 시간 수는 수집 기록이 남은 시간대 수입니다. 기록되지 않은 실행은 합계에서 빠집니다."));
  for (const day of days) {
    if (!day.hours) {
      detail.append(opsElement("p", `${day.utc_day} · 기록 없음`));
      continue;
    }
    const row = opsElement("details");
    const warning = day.rows_read >= limits.rows_read * 0.8 || day.rows_written >= limits.rows_written * 0.8;
    const title = opsElement("summary", `${day.utc_day} · ${day.hours}/24시간 · ${number(day.runs)}회`);
    const totals = opsElement("span", "", warning ? "ops-sample ops-cost ops-warning" : "ops-sample ops-cost");
    totals.append(opsElement("span", `읽기 ${percent(day.rows_read, limits.rows_read)}`),
      opsElement("span", `쓰기 ${percent(day.rows_written, limits.rows_written)}`));
    title.append(totals);
    row.append(title);
    if (day.jobs.length) {
      const names = { ...laneNames, topics: "토픽 분류", ai: "AI 실전·기록 보관" };
      row.append(opsTable(["작업", "기록", "읽기", "쓰기"], day.jobs.map(job => [
        names[job.job], `${number(job.runs)}회`, `${number(job.rows_read)}행`, `${number(job.rows_written)}행`,
      ])));
    }
    if (!day.attributed) row.append(opsElement("p", "작업별 기록이 일부 없어요. 이 날짜는 위 일별 합계를 기준으로 봐 주세요."));
    detail.append(row);
  }
  return detail;
}

function renderOperations(report) {
  const { size_bytes: size, usage, limits, rank, trend, registration } = report;
  const root = elements.operations;
  const overview = opsElement("dl", "", "ops-overview");
  function metric(label, value, warn = false) {
    const section = opsElement("div");
    section.append(opsElement("dt", label), opsElement("dd", value, warn ? "ops-warning" : ""));
    overview.append(section);
  }
  metric("주 DB 여유", size ? mb(Math.max(0, limits.bytes - size)) : "확인 중", size >= limits.bytes * 0.85);
  metric("하루 평균 증감", trend ? (trend.bytes_per_day > 0 ? "+" : "") + mb(trend.bytes_per_day) : "표본 수집 중");
  metric("오늘 수집 읽기", usage.runs ? percent(usage.rows_read, limits.rows_read) : "기록 없음", usage.rows_read >= limits.rows_read * 0.8);
  metric("오늘 수집 쓰기", usage.runs ? percent(usage.rows_written, limits.rows_written) : "기록 없음", usage.rows_written >= limits.rows_written * 0.8);
  const period = trend ? ` · ${formatDate(trend.since)} 이후 평균` : " · 1시간 이상 관측하면 증감 표시";
  const storage = size ? `주 DB ${mb(size)} / ${mb(limits.bytes)} 사용` : "주 DB 크기 확인 중";
  const observedDays = trend ? (Date.parse(report.as_of) - Date.parse(trend.since)) / 86400000 : 0;
  const estimate = size && observedDays >= 1 && trend.bytes_per_day > 0
    ? ` · 같은 증가 속도라면 한도까지 약 ${number(Math.max(0, Math.floor((limits.bytes - size) / trend.bytes_per_day)))}일` : "";
  const rows = report.account.map(row => [row.utc_day, percent(row.rows_read, limits.rows_read),
    percent(row.rows_written, limits.rows_written), formatDate(row.sampled_at)]);
  const detail = opsElement("details");
  const account = report.account.find(row => row.utc_day === report.utc_day);
  const caption = account
    ? `계정 전체 · 읽기 ${(100 * account.rows_read / limits.rows_read).toFixed(1)}% · 쓰기 ${(100 * account.rows_written / limits.rows_written).toFixed(1)}%`
    : "계정 전체 사용량 · 오늘 확인 기록 없음";
  const accountWarning = account && (account.rows_written >= limits.rows_written * 0.8 || account.rows_read >= limits.rows_read * 0.8);
  const accountTitle = opsElement("summary", caption, accountWarning ? "ops-warning" : "");
  if (account) accountTitle.append(opsElement("span", `${formatDate(account.sampled_at)} 확인`, "ops-sample"));
  detail.append(accountTitle);
  if (rows.length) detail.append(opsTable(["기준일(UTC)", "읽기", "쓰기", "확인 시각"], rows));
  else detail.append(opsElement("p", "최근 8일간 확인한 계정 기록이 없습니다."));
  detail.append(opsElement("p", "계정 사용량은 운영자가 확인한 시점의 값이며 집계 지연이 있습니다. 위 수집 사용량을 더하지 마세요."));
  root.replaceChildren(overview, opsElement("p", storage + period + estimate),
    opsElement("p", `${report.utc_day} UTC · 수집 ${usage.runs}회 종료 기준 · 한국 오전 9시 초기화. 화면 조회, 통계 저장, 수동 작업, 기록이 누락된 실행은 제외됩니다.`), detail);
  if (report.usage_days?.length) root.append(usageHistory(report.usage_days, limits));
  const info = rank ? `목차 ${rank.mode === "public" ? "사용 중" : "점검 중"} · ${rank.groups_count}묶음 · 정비 대기 ${rank.waiting}` : "목차 기록 없음";
  root.append(opsElement("h3", "최종 검사와 선별 대기"), opsElement("p", info));
  const jobs = new Map(report.lanes.map(item => [item.lane, item]));
  const lastCheck = new Map((jobs.get("finalize")?.events || []).map(event => [event.source, event]));
  const dc = report.dc.map(row => {
    const hours = (Date.parse(report.as_of) - Date.parse(row.covered_at)) / 3600000;
    const checked = lastCheck.get(row.source_key);
    const progress = checked?.intervals == null ? "—"
      : `${number(checked.intervals)}구간 저장` + (checked.unordered ? ` · 순서 불명 ${number(checked.unordered)}쪽` : "");
    return [sourceNames[row.source_key] || row.source_key, formatDate(row.covered_at),
      Number.isFinite(hours) ? `${Math.max(0, Math.floor(hours))}시간 전` : "미확인",
      progress,
      bounded(row.title, 500), [row.body, row.selected, row.approved].map(value => bounded(value, 500)).join(" / ")];
  });
  root.append(opsTable(["출처", "최근 확인 글 시각", "경과", "직전 검사", "제목", "본문 / 선정 / 발행"], dc),
    opsElement("p", "시각은 최종 검사로 확인한 가장 최근 글 기준입니다. 순서가 불분명한 페이지는 확인을 보류하므로 그 이전에도 미확인 구간이 남을 수 있습니다."));
  const waits = curationTimes(report);
  if (waits) root.append(waits);
  const curation = jobs.get("curation")?.events?.find(event => event.source === "pipeline");
  if (curation?.intake) {
    const c = curation.intake;
    const detail = opsElement("details", "", "ops-curation");
    detail.append(opsElement("summary", `DC 선별 · 본문 ${number(c.body_requests)}건 요청 · ${number(c.published)}건 공개`),
      opsElement("p", `${formatDate(curation.at)} · 특갤과 에활갤 합계입니다. 공개 건수에는 이전에 승인한 글도 포함될 수 있어요.`),
      opsTable(["단계", "직전 실행"], [
        ["제목", `${number(c.titles)}건 확인 · ${number(c.selected)}건 발굴`],
        ["본문 판정", `승인 ${number(c.approved)} · 배제 ${number(c.excluded)} · 건너뜀 ${number(c.skipped)} · 보류 ${number(c.review)}`],
        ["본문 접근", `없음 ${number(c.unavailable)} · 지연 ${number(c.deferred)} · 접근 대기 ${number(c.paused_galleries)}곳`],
        ["이미지", `대상 ${number(c.image_demand)}장 · 요청 ${number(c.image_requests_budget_used)}장 · 확인 ${number(c.images_seen)}장`],
        ["이미지 한도", `일부만 요청 ${number(c.image_partial_budget)}건 · 미요청 ${number(c.image_no_budget)}건`],
      ]));
    if (c.image_only_no_budget) detail.append(opsElement("p",
      `글 없이 이미지만 있는 게시물 ${number(c.image_only_no_budget)}건은 한도 때문에 이미지를 요청하지 못했어요.`, "ops-warning"));
    if (c.review_incomplete_images) detail.append(opsElement("p",
      `보류한 글 중 이미지를 모두 확인하지 못한 글은 ${number(c.review_incomplete_images)}건입니다. 다른 보류 사유도 있을 수 있어요.`));
    root.append(detail);
  }
  const gaps = report.dc.flatMap(({ source_key: key }) => {
    const sample = lastCheck.get(key);
    if (!sample?.id_window) return [];
    const count = sample.unchecked_ids ? `${number(sample.open_gaps)}구간의 번호 ${number(sample.unchecked_ids)}개 미확정` : "미확정 구간 없음";
    const seen = sample.unchecked_ids && Number.isSafeInteger(sample.seen_in_gaps)
      ? ` · 이 중 직전 검사에서 본 글 ${number(sample.seen_in_gaps)}개` : "";
    return [`${sourceNames[key] || key} · 최근 번호 ${number(sample.id_window)}개 중 ${count}${seen}`];
  });
  if (gaps.length) {
    for (const line of gaps) root.append(opsElement("p", line));
    root.append(opsElement("p", "직접 본 글도 페이지 순서를 확인하기 전까지는 미확정 구간에 남습니다. 삭제 글이나 결번도 있어 실제 누락 수는 알 수 없어요."));
  }
  const ai = new Map(report.ai.map(item => [item.source_key.replace(/^ai-practice-/, ""), item]));
  const data = [];
  const intakeRows = [];
  const gameRows = [];
  const scanRows = [];
  const stopNames = { lookback: "범위 도달", end: "마지막 쪽", time: "시간 한도", pages: "쪽수 한도", timeout: "요청 시간 초과" };
  const problems = [];
  if (report.history?.length) {
    const latest = Math.max(...report.history.map(row => Number(row.secondary_bytes)));
    const names = { crawl: "30일 지난 수집 기록", inventory: "중단한 과거 AI 후보" };
    const archived = report.history.map(row => {
      const title = names[row.family] || "기록";
      const late = row.enabled && (!row.checked_at || Date.parse(report.as_of) - Date.parse(row.checked_at) > 7200000);
      if (late) problems.push(`${title} 보관 지연`);
      const status = row.finished ? "완료" : !row.enabled ? "중지" : late ? "대기" : "진행 중";
      return [title, status, number(row.archived_rows), formatDate(row.checked_at)];
    });
    if (latest >= limits.bytes * 0.85) problems.push("보관 DB 여유 15% 이하");
    const note = latest ? `보관 DB ${mb(latest)} / ${mb(limits.bytes)} 사용 · 최근 보관 시점 기준` : "보관 DB 크기 확인 전";
    detail.append(opsElement("h3", "수집 기록 보관"), opsElement("p", note),
      opsTable(["대상", "상태", "누적 건수", "마지막 확인"], archived));
  }
  for (const [lane, name] of Object.entries(laneNames)) {
    const job = jobs.get(lane);
    const events = new Map((job?.events || []).map(event => [event.source, event]));
    const pipeline = events.get("pipeline");
    const threshold = lane === "finalize" ? 8 : ["dc", "fm"].includes(lane) ? 0.75 : 2;
    if (job && Date.parse(report.as_of) - Date.parse(pipeline?.at || job.at) > threshold * 3600000) problems.push(`${name} 기록 지연`);
    if (lane === "ai") for (const [key, row] of ai) {
      if (!events.has(key)) events.set(key, { source: key, status: row.last_status,
        at: row.last_attempt_at, success_at: row.last_success_at });
    }
    if (!pipeline) data.push([name, "기록 대기", "—", "—", "—"]);
    for (const [key, event] of events) {
      const source = lane === "ai" ? ai.get(key) : null;
      const counts = event.intake;
      if (lane === "game" && key !== "pipeline" && counts?.listing) {
        gameRows.push([sourceNames[key] || key, healthNames[counts.listing], formatDate(counts.listing_success_at),
          [counts.direct, counts.no_evidence, counts.failed].map(number).join(" / "),
          [counts.decisions, counts.included].map(number).join(" / ")]);
      }
      if (source && counts) {
        intakeRows.push([source.name || key, `${healthNames[counts.listing]} · ${number(counts.listed)}건`,
          formatDate(counts.listing_success_at),
          [counts.bodies, counts.incomplete, counts.held].map(number).join(" / "),
          `${number(counts.decisions)} / ${number(counts.included)}`, formatDate(event.at)]);
      }
      const archive = lane === "ai" && key === "history";
      const topics = lane === "game" && key === "topics";
      const title = archive ? "비공개 기록 보관" : topics ? "커뮤니티 토픽" :
        key === "pipeline" ? name : `${name} · ${source?.name || sourceNames[key] || key}`;
      const scan = event.scan;
      if (scan) {
        const goal = scan.target == null ? "—" : `${number(scan.target)}분`;
        const age = scan.oldest == null ? "—" : `${number(scan.oldest)}분 전`;
        scanRows.push([sourceNames[key] || key, `${number(scan.pages)}쪽 · ${number(scan.posts)}건`,
          stopNames[scan.reason], goal, age]);
      }
      if (topics && Date.parse(report.as_of) - Date.parse(event.at) > threshold * 3600000) problems.push("토픽 기록 지연");
      const blocked = source?.retry_at && Date.parse(source.retry_at) > Date.parse(report.as_of);
      const label = blocked ? `429 대기 · ${formatDate(source.retry_at)}까지` : healthNames[event.status] || "미확인";
      if (blocked || ["failed", "failure", "partial", "critical", "blocked"].includes(event.status)) {
        problems.push(`${title} ${label}` + (scan ? ` · ${stopNames[scan.reason]} (${number(scan.pages)}쪽 확인)` : ""));
      }
      const outcome = archive && event.reports != null ? `${label} · 진단 ${number(event.reports)}건` : label;
      data.push([title, outcome, formatDate(event.at), formatDate(event.success_at || source?.last_success_at),
        formatDate(event.problem_at)]);
    }
  }
  const status = opsElement("details");
  status.append(opsElement("summary", "출처별 마지막 실행과 성공 기록"),
    opsTable(["수집 경로", "상태", "최근 기록", "마지막 성공", "최근 문제"], data),
    opsElement("p", "실행 상태는 출처별로 다를 수 있습니다. 보류에는 요청 예산 소진과 재시도 대기도 포함됩니다."));
  if (scanRows.length) status.append(opsElement("h3", "최근 글 탐색 범위"),
    opsTable(["출처", "목록 확인", "종료 이유", "목표 범위", "가장 오래된 글"], scanRows),
    opsElement("p", "목록 건수에는 중복이 포함될 수 있어요. 일부만 처리한 출처는 수집을 시작할 때 가장 오래된 글이 몇 분 전 글이었는지 표시합니다. 중간에 확인하지 못한 글이 있을 수 있어요."));
  root.append(opsElement("h3", "수집 상태"),
    opsElement("p", problems.length ? problems.join(" · ") : jobs.size < Object.keys(laneNames).length
      ? "아직 실행 기록이 없는 경로가 있습니다." : "최근 기록에서 실패가 발견되지 않았습니다.", problems.length ? "ops-warning" : ""), status);
  const game = jobs.get("game")?.events?.find(event => event.source === "pipeline");
  if (game?.intake || gameRows.length || intakeRows.length) {
    const intake = opsElement("details");
    intake.append(opsElement("summary", "게임소식·AI 실전 선정 결과"));
    if (game?.intake) {
      const g = game.intake;
      const held = g.unverified_links ? ` 최신 목록과 발행일을 확인할 수 없는 관련 링크 ${number(g.unverified_links)}건은 보류했어요.` : "";
      intake.append(opsElement("p", `게임소식 · ${formatDate(game.at)} · 판정 ${number(g.decisions)}건 중 선정 ${number(g.included)}건, 검토 ${number(g.review)}건, 중복 제외 ${number(g.duplicates)}건. 판정 전에 기존 처리 ${number(g.evaluated_before)}건, 같은 기사의 다른 주소 ${number(g.variants)}건을 건너뛰었어요.${held}`));
    }
    if (gameRows.length) {
      intake.append(opsTable(["게임 매체", "목록", "목록 성공", "상세 근거 있음 / 없음 / 열기 실패", "판정 / 선정"], gameRows),
        opsElement("p", "상세 근거는 기사 화면에서 직접 확인한 내용입니다. 목록만으로도 판정할 수 있어요. 본문 근거가 없거나 상세 링크를 열지 못하면 해당 매체를 일부 처리로 표시합니다."));
    }
    if (intakeRows.length) {
      intake.append(opsTable(["AI 출처", "목록", "목록 성공", "본문 완료 / 미완료 / 보류", "판정 / 선정", "최근 시도"], intakeRows),
        opsElement("p", "출처마다 마지막으로 시도한 실행을 표시합니다. 목록에는 이미 처리한 글이 포함되고 본문에는 이전에 발견한 후보가 포함될 수 있어요. 보류에는 요청 한도나 확인할 근거가 부족한 경우가 포함됩니다. 선정 건수는 공개된 글 수와 다를 수 있어요."));
    }
    root.append(intake);
  }
  const pending = opsElement("details");
  pending.append(opsElement("summary", `AI 실전 최근 후보 · 등록 전 ${number(registration.entries)}${registration.manifests > 100 ? "+" : ""}건`),
    opsTable(["출처", "최근 미시도", "다시 확인", "시각 대기", "재등장 대기"], report.ai.map(row =>
      [row.name + (row.retry_truncated ? " (표본)" : ""), bounded(row.recent, 50),
        ...[row.retry_ready, row.retry_waiting, row.retry_held].map(value => value == null ? "—" : number(value))])),
    opsElement("p", "최근 미시도는 지난 14일간 등록한 후보입니다. 시각 대기는 재시도 예정 시각이 남은 항목이고, 재등장 대기는 최근 목록에 다시 올라올 때 확인합니다. 출처별 수집 시각과 접근 제한은 별도입니다."));
  if (report.ai.some(row => row.retry_truncated)) {
    pending.append(opsElement("p", "표본으로 표시한 출처는 최근·과거 경로별 마지막 시도 50건씩만 집계했습니다."));
  }
  root.append(pending);
}

async function loadOperations() {
  if (!aiRules.active || elements.operationsRefresh.disabled) return;
  const epoch = aiRules.epoch;
  elements.operationsRefresh.disabled = true;
  setStatus(elements.operationsStatus, "운영 현황을 불러오는 중입니다.");
  try {
    const report = await requestJson("/api/operations");
    if (epoch !== aiRules.epoch || !aiRules.active) return;
    renderOperations(report);
    setStatus(elements.operationsStatus, `${formatDate(report.as_of)} 기준 · 시각은 한국시간, 사용량 기준일은 UTC`);
  } catch (error) {
    if (epoch !== aiRules.epoch) return;
    if (error instanceof ApiError && error.status === 401) {
      showLogin("관리자 세션이 만료되었습니다. 다시 로그인해 주세요.");
      return;
    }
    elements.operations.replaceChildren();
    setStatus(elements.operationsStatus, "운영 현황을 불러오지 못했습니다.", "error");
  } finally {
    if (epoch === aiRules.epoch) elements.operationsRefresh.disabled = false;
  }
}

function renderLinks(items) {
  elements.linkList.replaceChildren();
  if (!items.length) {
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = "아직 발급된 시크릿 링크가 없습니다.";
    elements.linkList.append(empty);
    return;
  }

  for (const item of items) {
    const card = document.createElement("article");
    card.className = "link-card";
    card.dataset.active = String(Boolean(item.active));

    const copy = document.createElement("div");
    copy.className = "link-card-copy";
    const label = document.createElement("strong");
    label.textContent = String(item.label || `링크 ${item.id}`);
    const meta = document.createElement("div");
    meta.className = "link-meta";
    meta.append(
      createMeta(item.active ? "사용 가능" : item.revoked_at ? "폐기됨" : "만료됨"),
      createMeta(`발급 ${formatDate(item.created_at)}`),
      createMeta(`최근 사용 ${formatDate(item.last_used_at)}`),
      createMeta(item.expires_at ? `만료 ${formatDate(item.expires_at)}` : "자동 만료 없음")
    );
    copy.append(label, meta);
    card.append(copy);

    if (item.active) {
      const actions = document.createElement("div");
      actions.className = "link-card-actions";
      const revokeButton = document.createElement("button");
      revokeButton.className = "button button-danger";
      revokeButton.type = "button";
      revokeButton.textContent = "폐기";
      revokeButton.addEventListener("click", () => void revokeLink(item, revokeButton));
      actions.append(revokeButton);
      card.append(actions);
    }

    elements.linkList.append(card);
  }
}

async function loadLinks() {
  const epoch = aiRules.epoch;
  if (!aiRules.active) return;
  elements.refreshButton.disabled = true;
  setStatus(elements.linksStatus, "목록을 불러오는 중입니다.");
  try {
    const payload = await requestJson("/api/auth/admin/links");
    if (!aiRules.active || epoch !== aiRules.epoch) return;
    const items = Array.isArray(payload?.items) ? payload.items : [];
    renderLinks(items);
    setStatus(elements.linksStatus, `총 ${items.length}개의 링크가 있습니다.`);
  } catch (error) {
    if (epoch !== aiRules.epoch) return;
    if (error instanceof ApiError && error.status === 401) {
      showLogin("관리자 세션이 만료되었습니다. 다시 로그인해 주세요.");
      return;
    }
    setStatus(elements.linksStatus, error.message, "error");
  } finally {
    elements.refreshButton.disabled = false;
  }
}

async function revokeLink(item, button) {
  const epoch = aiRules.epoch;
  if (!window.confirm(`「${item.label}」 시크릿 링크를 폐기할까요?\n이미 인증된 세션도 다음 확인부터 사용할 수 없게 됩니다.`)) {
    return;
  }
  button.disabled = true;
  setStatus(elements.linksStatus, "링크를 폐기하는 중입니다.");
  try {
    const payload = await requestJson("/api/auth/admin/links/revoke", {
      method: "POST",
      body: { id: item.id },
    });
    if (epoch !== aiRules.epoch) return;
    renderLinks(Array.isArray(payload?.items) ? payload.items : []);
    setStatus(elements.linksStatus, "시크릿 링크를 폐기했습니다.", "success");
  } catch (error) {
    if (epoch !== aiRules.epoch) return;
    if (error instanceof ApiError && error.status === 401) {
      showLogin("관리자 세션이 만료되었습니다. 다시 로그인해 주세요.");
      return;
    }
    button.disabled = false;
    setStatus(elements.linksStatus, error.message, "error");
  }
}

elements.loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submitButton = elements.loginForm.querySelector("button[type='submit']");
  const password = elements.password.value;
  elements.password.value = "";
  submitButton.disabled = true;
  setStatus(elements.loginStatus, "로그인 중입니다.");
  try {
    const session = await requestJson("/api/auth/admin/login", {
      method: "POST",
      body: { password },
    });
    if (session?.state !== "admin") {
      throw new Error("관리자 세션을 확인하지 못했습니다.");
    }
    showManagement();
    await Promise.allSettled([loadLinks(), loadAiRules(true), loadOperations()]);
  } catch (error) {
    showLogin(error.message);
    elements.password.focus();
  } finally {
    submitButton.disabled = false;
  }
});

elements.createForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const epoch = aiRules.epoch;
  const submitButton = elements.createForm.querySelector("button[type='submit']");
  submitButton.disabled = true;
  elements.secretResult.hidden = true;
  setStatus(elements.createStatus, "시크릿 링크를 생성하는 중입니다.");
  try {
    const payload = await requestJson("/api/auth/admin/links", {
      method: "POST",
      body: {
        label: elements.linkLabel.value,
        expires_in_days: Number(elements.linkExpiry.value),
      },
    });
    if (epoch !== aiRules.epoch) return;
    elements.secretUrl.value = String(payload?.secret_url || "");
    elements.secretResult.hidden = false;
    elements.linkLabel.value = "";
    setStatus(elements.createStatus, "시크릿 링크를 생성했습니다. 아래 주소를 지금 저장하세요.", "success");
    await loadLinks();
    if (epoch !== aiRules.epoch) return;
    elements.secretUrl.focus();
    elements.secretUrl.select();
  } catch (error) {
    if (epoch !== aiRules.epoch) return;
    if (error instanceof ApiError && error.status === 401) {
      showLogin("관리자 세션이 만료되었습니다. 다시 로그인해 주세요.");
      return;
    }
    setStatus(elements.createStatus, error.message, "error");
  } finally {
    submitButton.disabled = false;
  }
});

elements.copyButton.addEventListener("click", async () => {
  const value = elements.secretUrl.value;
  if (!value) {
    return;
  }
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    elements.secretUrl.focus();
    elements.secretUrl.select();
    document.execCommand("copy");
  }
  setStatus(elements.createStatus, "시크릿 링크를 클립보드에 복사했습니다.", "success");
});

elements.refreshButton.addEventListener("click", () => void loadLinks());
elements.aiContent.addEventListener("input", () => { aiRules.editVersion++; updateAiControls(); });
elements.aiForm.addEventListener("submit", event => { event.preventDefault(); void saveAiRules(); });
elements.aiReload.addEventListener("click", () => void loadAiRules(true));
elements.aiRefresh.addEventListener("click", () => void loadAiRules(false));
elements.operationsRefresh.addEventListener("click", () => void loadOperations());

elements.logoutButton.addEventListener("click", async () => {
  elements.logoutButton.disabled = true;
  try {
    await requestJson("/api/auth/admin/logout", { method: "POST", body: {} });
  } catch {
    // Showing the login form is still correct when a stale session cannot log out.
  } finally {
    elements.logoutButton.disabled = false;
    showLogin();
    elements.password.focus();
  }
});

async function initialize() {
  try {
    const session = await requestJson("/api/auth/session");
    if (session?.state === "admin") {
      showManagement();
      await Promise.allSettled([loadLinks(), loadAiRules(true), loadOperations()]);
      return;
    }
    showLogin();
    elements.password.focus();
  } catch (error) {
    showLogin(`인증 상태를 확인하지 못했습니다: ${error.message}`);
  }
}

void initialize();
