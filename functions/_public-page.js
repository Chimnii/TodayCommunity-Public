import { ARCHIVE_PATHS, TRACKING_QUERY_KEYS, archiveTargetFromUrl, communityPostTime } from "../dashboard/archive-routes.js";

const ORIGIN = "https://todaycommunity.chiment.kr";
const LEGACY_HOST = "todaycommunity.pages.dev";
const INFORMATION_PATHS = new Set(["/about", "/privacy"]);
const PUBLIC_ARCHIVES = Object.freeze({
  "dcinside-singularity": ["특이점이 온다", "디시인사이드 특이점이 온다 갤러리 (특갤) 실시간 인기글 모음.", "community"],
  "dcinside-agent-stack": ["AI 활용", "디시인사이드 AI 활용 갤러리 (에활갤) 실시간 인기글 모음.", "community"],
  "fmkorea-munich": ["뮌헨", "에펨코리아 바이에른 뮌헨 관련 실시간 인기글 모음.", "community"],
  "game-news": ["게임 뉴스", "게임 신작·개발·인터뷰와 업계 동향을 모은 게임 뉴스.", "article"],
  "ai-practice": ["AI 실전", "AI를 실제 업무와 일상에 적용한 구축·운영 사례 모음.", "article"],
  all: ["모두", "모든 공개 아카이브의 글을 최신순으로 모았습니다.", "mixed"],
});
const ARCHIVE_LABELS = { "dcinside-singularity": "특이점", "dcinside-agent-stack": "AI활용",
  "fmkorea-munich": "Bayern", "game-news": "게임뉴스", "ai-practice": "AI실전" };
const ARCHIVE_HEADINGS = Object.freeze({
  "dcinside-singularity": "특갤 인기글 모음",
  "dcinside-agent-stack": "AI 활용갤(에활갤) 인기글 모음",
  "fmkorea-munich": "바이에른 뮌헨 인기글 모음",
  "game-news": "게임 뉴스 모음",
  "ai-practice": "AI 실전 사례 모음",
  all: "커뮤니티 인기글·게임 뉴스·AI 실전 모음",
});
const ARCHIVE_SELECTIONS = Object.freeze({
  "dcinside-singularity": {
    description: "추천·댓글 반응과 말머리로 후보를 찾고, 일반 글에서도 AI 소식과 사용 경험을 찾아 본문을 검토합니다.",
    url: "/about#singularity-selection",
  },
  "dcinside-agent-stack": {
    description: "추천·댓글 반응과 말머리로 후보를 찾고, 일반 글에서도 AI 도구 활용과 바이브 코딩 경험을 찾아 본문을 검토합니다.",
    url: "/about#ai-selection",
  },
  "fmkorea-munich": {
    description: "포텐의 뮌헨·바이에른 검색 글과 해외축구 바이에른 게시판의 추천·댓글 기준을 통과한 글을 함께 모읍니다.",
    url: "/about#munich-selection",
  },
  "game-news": {
    description: "신작·개발·인터뷰·업계 소식을 출처와 발행일로 살펴보고, 제목을 눌러 기사 원문을 읽을 수 있습니다.",
    url: "/about#game-news-selection",
  },
  "ai-practice": {
    description: "생활 비서·프로젝트 운영·모델 협의의 구체적인 방법과 시행착오를 선별합니다. 한국어 요약을 펼쳐 읽고 원문을 확인할 수 있습니다.",
    url: "/about#ai-practice-selection",
  },
  all: {
    description: "특갤·AI 활용갤·바이에른 뮌헨·게임 뉴스·AI 실전을 출처와 함께 비교하고, 관심 있는 주제의 탭으로 좁혀볼 수 있습니다.",
    url: "/about#about-archives",
  },
});
const SUBJECT_LABELS = { business: "biz", development: "dev", platform: "store",
  release: "launch", technology: "tech", other: "etc" };
const AUTH_COOKIE = /(?:^|;\s*)(?:__Host-tc_authenticated|__Host-tc_admin)=/;
const number = new Intl.NumberFormat("ko-KR");
const date = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul", year: "2-digit", month: "2-digit", day: "2-digit" });
const time = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}

function serializeJson(value) {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function count(value) {
  const result = Number(value);
  return Number.isSafeInteger(result) ? result : 0;
}

function formatDate(value, formatter) {
  const parsed = new Date(value);
  return value && Number.isFinite(parsed.getTime()) ? formatter.format(parsed) : "기록 없음";
}

function safeUrl(value) {
  try {
    const url = new URL(String(value));
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch { return null; }
}

export function publicPageState(request) {
  const url = new URL(request.url);
  const target = archiveTargetFromUrl(url);
  const known = Object.hasOwn(PUBLIC_ARCHIVES, target);
  const favorites = target === "favorites";
  const privateRequest = AUTH_COOKIE.test(request.headers.get("cookie") || "") || request.headers.has("authorization");
  const baseQuery = [...url.searchParams.keys()].every(key => TRACKING_QUERY_KEYS.has(key));
  const canonical = `${ORIGIN}${known || favorites ? ARCHIVE_PATHS[target] : "/"}`;
  const [label, lead, kind] = known ? PUBLIC_ARCHIVES[target] : favorites
    ? ["즐겨찾기", "시크릿 사용자들이 함께 저장한 글.", "mixed"]
    : ["아카이브를 찾을 수 없습니다", "아카이브 탭에서 공개 목록을 선택해 주세요.", "community"];
  const selection = known ? ARCHIVE_SELECTIONS[target] : null;
  const description = selection ? `${lead} ${selection.description}` : lead;
  const heading = known ? ARCHIVE_HEADINGS[target] : label;
  return { target, known, favorites, privateRequest, canonical, label, lead, kind, description, selection,
    heading,
    title: known ? `${heading} | 오늘의 커뮤니티` : "오늘의 커뮤니티",
    shareTitle: known ? `${heading} | 오늘의 커뮤니티` : "오늘의 커뮤니티",
    robots: !known ? "noindex, nofollow" : privateRequest || !baseQuery || url.origin !== ORIGIN ? "noindex, follow" : "index, follow",
    renderArchive: known && baseQuery && !privateRequest,
    status: known || favorites ? 200 : 404,
  };
}

export async function servePublicDocument(context, loadArchive) {
  const url = new URL(context.request.url);
  const legacyHost = url.hostname === LEGACY_HOST;
  const informationPath = url.pathname.replace(/\/$/, "");
  if (INFORMATION_PATHS.has(informationPath)) {
    if (legacyHost || informationPath !== url.pathname) {
      return Response.redirect(`${legacyHost ? ORIGIN : url.origin}${informationPath}${url.search}`, 301);
    }
    const asset = await context.next();
    if (url.origin === ORIGIN || !asset.ok) return asset;
    const response = new Response(asset.body, asset);
    response.headers.set("x-robots-tag", "noindex, follow");
    return response;
  }

  const target = archiveTargetFromUrl(url);
  const path = Object.hasOwn(ARCHIVE_PATHS, target) ? ARCHIVE_PATHS[target] : null;
  if (!path && url.pathname !== "/") return context.next();
  const hasLegacyTarget = url.searchParams.has("target");
  if (path && (legacyHost || url.pathname !== path || hasLegacyTarget)) {
    // Preserve the spelling and ordering of the query parameters we keep.
    const query = hasLegacyTarget ? url.search.slice(1).split("&")
      .filter(part => !new URLSearchParams(`?${part}`).has("target")).join("&") : url.search.slice(1);
    return Response.redirect(`${legacyHost ? ORIGIN : url.origin}${path}${query ? `?${query}` : ""}`, 301);
  }
  return renderPublicPage(context, loadArchive);
}

function cell(value, className) {
  return `<span class="board-cell ${className}" role="cell">${escapeHtml(value)}</span>`;
}

function articlePublicationDate(post) {
  if (post.created_at_basis !== "source" || !post.created_at || !Number.isFinite(Date.parse(post.created_at))) return "-";
  if (post.created_at_precision === "date") {
    const raw = /^\d{4}-\d{2}-\d{2}/.exec(String(post.created_at_raw || ""))
      || /^\d{4}-\d{2}-\d{2}/.exec(String(post.created_at));
    if (raw) return raw[0].slice(2).replaceAll("-", ".");
  }
  return formatDate(post.created_at, date).replaceAll("-", ".");
}

function openingAttribute(post) {
  return Number.isSafeInteger(post.post_id) && post.post_id > 0 ? ` data-open-post="${post.post_id}"` : "";
}

function renderAiSummary(post, id, url) {
  const summary = escapeHtml(String(post.summary || "").replace(/\s+/g, " ").trim());
  const original = post.archive_key === "ai-practice" && post.original_title ? `<dl class="ai-summary-metadata"><dt>${post.evidence_level === "introduction" ? "소개 원제" : "원제"}</dt><dd>${escapeHtml(post.original_title)}</dd></dl>` : "";
  const published = `<span class="article-summary-date">발행일 ${escapeHtml(articlePublicationDate(post))}</span>`;
  return `<div class="ai-summary-row" role="row" id="${id}" hidden><div class="ai-summary-content" role="cell" aria-labelledby="${id}-toggle"><p class="ai-summary-text">${summary}</p>${original}${url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer noopener"${openingAttribute(post)}>원문 읽기 ↗</a>` : ""}${published}</div></div>`;
}

function renderPosts(payload, page) {
  if (!payload.posts.length) return '<div class="board-state" role="row"><span role="cell">아직 저장된 글이 없습니다.</span></div>';
  return payload.posts.map((post, index) => {
    const ai = post.archive_key === "ai-practice";
    const hasSummary = ai || (post.archive_key === "game-news" && String(post.summary || "").trim());
    const article = ai || post.archive_key === "game-news" || page.kind === "article";
    const source = payload.sources?.find(source => source.source_key === post.source_key);
    const sourceKey = String(source?.site_name || post.source_key || "").toLowerCase().replace(/^(?:game-news|ai-practice)-/, "");
    const sourceLabel = ai ? post.publisher || source?.board_name || "-" : ({ inven: "inv", thisisgame: "tig" })[sourceKey] || sourceKey.slice(0, 3) || "-";
    const subject = article ? SUBJECT_LABELS[post.subject] || post.subject || "-" : String(post.subject || "");
    const mobileSubject = ({ "생활 비서": "비서", "프로젝트 운영": "플젝", "모델 협의": "협의" })[subject] || subject;
    const subjectCell = ai
      ? `<span class="board-cell cell-subject" role="cell" aria-label="${escapeHtml(subject)}"><span class="subject-preview-desktop">${escapeHtml(subject)}</span><span class="subject-preview-mobile">${escapeHtml(mobileSubject)}</span></span>`
      : cell(page.kind === "mixed" && article ? `${sourceLabel}-${subject}` : subject, "cell-subject");
    const sourceCell = cell(page.kind === "mixed" ? ARCHIVE_LABELS[post.archive_key] || "-" : sourceLabel, "cell-source");
    const title = String(post.title || "제목 없음");
    const url = safeUrl(post.post_url);
    const comments = Math.max(0, count(post.comments));
    const titleContent = `<span class="post-title-text">${escapeHtml(title)}</span>${!article ? `<span class="post-comment-count" aria-hidden="true">[${number.format(comments)}]</span>` : ""}`;
    const summaryId = `ai-summary-ssr-${index + 1}`;
    const toggle = hasSummary ? `<button type="button" id="${summaryId}-toggle" class="ai-summary-toggle" aria-label="${escapeHtml(title)}, 요약과 원문 정보" aria-expanded="false" aria-controls="${summaryId}"><span class="ai-summary-label">요약</span></button>` : "";
    const titleCell = `<span class="board-cell cell-title${hasSummary ? " cell-title-with-summary" : ""}" role="cell">${url
      ? `<a class="post-title-content" href="${escapeHtml(url)}" target="_blank" rel="noreferrer noopener"${openingAttribute(post)} title="${escapeHtml(title)}" aria-label="${escapeHtml(article ? `${title}, 원문 열기` : `${title}, 댓글 ${comments}개, 원문 열기`)}">${titleContent}</a>`
      : `<span class="post-title-content">${titleContent}</span>`}${toggle}</span>`;
    const dateLabel = article ? articlePublicationDate(post) : formatDate(post.created_at, date).replaceAll("-", ".");
    const stamp = !article && communityPostTime(post);
    const votes = page.kind === "mixed" && article ? "-" : number.format(count(post.upvotes));
    const time = stamp ? `<time class="post-clock" datetime="${stamp.iso}" aria-label="${escapeHtml(stamp.label)}">${stamp.compact}</time>` : "";
    const upvoteCell = `<span class="board-cell cell-upvotes numeric-cell" role="cell">${escapeHtml(votes)}${time}</span>`;
    const dateCell = `<span class="board-cell cell-date numeric-cell" role="cell"${stamp ? ` title="${escapeHtml(stamp.label)}"` : ""}>${escapeHtml(dateLabel)}</span>`;
    return `<article class="board-row post-row" role="row">${cell(post.external_post_id || "-", "cell-number numeric-cell")}${page.kind === "mixed" ? sourceCell + subjectCell : subjectCell + sourceCell}${titleCell}${upvoteCell}${dateCell}${cell("", "cell-feedback")}${cell("", "cell-favorite")}</article>${hasSummary ? renderAiSummary(post, summaryId, url) : ""}`;
  }).join("");
}

function basicApiUrl(target) {
  return `/api/archive?${new URLSearchParams({ target, page: "1", page_size: "30", min_upvotes: "0", min_comments: "0", sort: target === "ai-practice" ? "first_published_at" : "created_at", view: "list" })}`;
}

function renderTopics(trends) {
  const topics = Array.isArray(trends?.topics) ? trends.topics : [];
  return topics.map(topic => {
    const id = count(topic?.topic_id);
    const label = String(topic?.label || "").trim();
    if (id <= 0 || !label) return "";
    const posts = number.format(Math.max(0, count(topic?.post_count)));
    const representative = Array.isArray(topic.representative_posts)
      ? topic.representative_posts.find(post => String(post?.title || "").trim() && safeUrl(post?.post_url)) : null;
    const source = representative
      ? `<a class="topic-source" href="${escapeHtml(safeUrl(representative.post_url))}" target="_blank" rel="noopener noreferrer" ${openingAttribute(representative)} title="${escapeHtml(representative.title)}">대표 글: ${escapeHtml(representative.title)}</a>` : "";
    return `<article class="topic-entry"><button class="topic-item" type="button" data-topic-id="${id}" aria-pressed="false" aria-label="${escapeHtml(`${label}, ${posts}개 글`)}"><span class="topic-label">${escapeHtml(label)}</span><span class="topic-count">(${posts}개)</span></button>${source}</article>`;
  }).join("");
}

// The response is never cached separately from /api/archive. The same public
// handler, cache keys and active/public/hidden filters serve people and crawlers.
export async function renderPublicPage(context, loadArchive) {
  const page = publicPageState(context.request);
  const templateHeaders = new Headers(context.request.headers);
  // A conditional/range request must not bypass the dynamic document policy by
  // producing a static-asset 304/206 before we rewrite metadata and content.
  for (const name of ["if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "if-range", "range"]) templateHeaders.delete(name);
  const template = await context.next(new Request(new URL("/", context.request.url), { headers: templateHeaders }));
  if (!template.ok || !template.headers.get("content-type")?.includes("text/html")) return template;

  let payload = null;
  let bootstrap = null;
  if (page.renderArchive && context.request.method !== "HEAD") {
    const apiUrl = basicApiUrl(page.target);
    const headers = new Headers({ accept: "application/json" });
    // Preserve explicit refreshes, but never forward cookies or private queries.
    for (const name of ["cache-control", "x-tc-refresh"]) {
      if (context.request.headers.has(name)) headers.set(name, context.request.headers.get(name));
    }
    try {
      const response = await loadArchive({ ...context, request: new Request(new URL(apiUrl, context.request.url), { headers }) });
      if (!response.ok) throw new Error("Public archive unavailable");
      payload = await response.json();
      if (payload?.target !== page.target || !Array.isArray(payload.posts) || payload.posts.length > 30) throw new Error("Invalid public archive response");
      const expires = Number(response.headers.get("x-tc-expires-at"));
      // A forced reload just paid for a live D1 read. Hand it to this private
      // document once, without a second network request or a shared cache write.
      const live = response.headers.get("x-tc-cache") === "bypass"
        && response.headers.get("cache-control") === "no-store";
      // Old edge entries without this header are rendered, but never reused by
      // the browser. No new cache layer may extend the existing 120-second TTL.
      const handoffLimit = Date.now() + 15_000;
      const cachedUntil = Number.isFinite(expires) && expires > 0 ? Math.min(handoffLimit, expires) : 0;
      bootstrap = { version: 1, api_url: apiUrl, payload, expires_at: live ? handoffLimit : cachedUntil };
    } catch {
      payload = null;
      page.status = 503;
      page.robots = "noindex, follow";
    }
  }

  const headers = new Headers(template.headers);
  headers.set("cache-control", "private, no-store");
  headers.set("x-robots-tag", page.robots);
  headers.set("x-content-type-options", "nosniff");
  for (const name of ["etag", "last-modified", "content-length"]) headers.delete(name);
  if (page.status === 503) headers.set("retry-after", "60");
  const response = new Response(context.request.method === "HEAD" ? null : template.body, { status: page.status, headers });
  if (context.request.method === "HEAD") return response;

  const rewriter = new HTMLRewriter()
    .on("title", { element(element) { element.setInnerContent(page.title); } })
    .on('meta[name="description"]', { element(element) { element.setAttribute("content", page.description); } })
    .on('link[rel="canonical"]', { element(element) { element.setAttribute("href", page.canonical); } })
    .on('meta[name="twitter:title"]', { element(element) { element.setAttribute("content", page.shareTitle); } })
    .on('meta[name="twitter:description"]', { element(element) { element.setAttribute("content", page.description); } })
    .on('meta[name="robots"], meta[property="og:title"], meta[property="og:description"], meta[property="og:url"], meta[property="og:type"], meta[property="og:site_name"]', { element(element) { element.remove(); } })
    .on("head", { element(element) {
      element.append(`<meta name="robots" content="${page.robots}"><meta property="og:title" content="${escapeHtml(page.shareTitle)}"><meta property="og:description" content="${escapeHtml(page.description)}"><meta property="og:url" content="${escapeHtml(page.canonical)}"><meta property="og:type" content="website"><meta property="og:site_name" content="오늘의 커뮤니티">${bootstrap ? `<script id="archive-bootstrap" type="application/json">${serializeJson(bootstrap)}</script>` : ""}`, { html: true });
    } })
    .on("body", { element(element) {
      element.setAttribute("data-content-kind", page.kind);
      element.setAttribute("data-archive-key", page.target);
      if (page.privateRequest) element.setAttribute("data-private-request", "true");
    } })
    .on("#archive-title", { element(element) { element.setInnerContent(page.heading); } })
    .on("#sort-select option", { element(element) {
      if (page.target !== "ai-practice") return;
      if (element.getAttribute("value") === "first_published_at") {
        element.removeAttribute("hidden");
        element.removeAttribute("disabled");
        element.setAttribute("selected", "");
      } else {
        element.setAttribute("hidden", "");
        element.setAttribute("disabled", "");
        element.removeAttribute("selected");
      }
    } })
    .on("#source-description", { element(element) {
      const detail = page.selection
        ? `<span>${escapeHtml(page.selection.description)} <a class="selection-guide-link" href="${escapeHtml(page.selection.url)}">선별 기준</a></span>`
        : "<span data-nosnippet>목록에서 글의 제목과 원문 링크를 확인할 수 있습니다.</span>";
      element.setInnerContent(`${escapeHtml(page.lead)}<br>${detail}`, { html: true });
    } })
    .on("#archive-tabs a", { element(element) {
      const target = archiveTargetFromUrl(new URL(element.getAttribute("href"), ORIGIN));
      const selected = target === page.target;
      element.setAttribute("aria-selected", String(selected));
      // All links remain keyboard reachable before the JS tab controls attach.
      element.setAttribute("tabindex", "0");
    } });

  if (payload) {
    if (page.kind === "community") {
      // Reuse the exact public API payload: no extra query or freshness window.
      const trends = payload.topic_trends;
      const topics = renderTopics(trends);
      rewriter.on("#topic-panel", { element(element) { element.removeAttribute("hidden"); } })
        .on("#topic-list", { element(element) { element.setInnerContent(topics, { html: true }); } })
        .on("#topic-empty", { element(element) {
          if (!topics) element.removeAttribute("hidden");
          element.setInnerContent(topics ? "" : trends ? "반복해서 다뤄진 토픽이 아직 없습니다." : "첫 토픽 분석이 완료되면 여기에 표시됩니다.");
        } })
        .on("#topic-panel-scope", { element(element) {
          element.setInnerContent(trends
            ? `해당 기간 수집 글 ${number.format(Math.max(0, count(trends.eligible_post_count)))}개 중 ${number.format(Math.max(0, count(trends.analyzed_post_count)))}개의 제목·말머리를 분석했습니다. 전체 게시판의 통계는 아닙니다.`
            : "수집한 글의 제목·말머리에서 반복되는 주제를 묶습니다. 전체 게시판의 통계는 아닙니다.");
        } })
        .on("#topic-panel-meta", { element(element) {
          element.setInnerContent(trends
            ? `${number.format(Math.max(0, count(trends.window_hours)))}시간 기준 · ${formatDate(trends.generated_at, time)} 갱신`
            : "제목·말머리 기준");
        } });
    }
    const total = Math.max(0, count(payload.summary?.total_posts));
    rewriter.on("#posts", { element(element) {
      element.setInnerContent(renderPosts(payload, page), { html: true });
      element.setAttribute("style", `--reserved-row-count: ${Math.max(3, payload.posts.length)}`);
    } })
      .on("#archive-board", { element(element) { element.setAttribute("aria-busy", "false"); element.setAttribute("aria-label", `${page.label} 저장 글`); } })
      .on("#summary-total", { element(element) { element.setInnerContent(number.format(total)); } })
      .on("#summary-latest", { element(element) { element.setInnerContent(formatDate(payload.summary?.latest_seen_at, time)); } })
      .on("#result-count", { element(element) { element.setInnerContent(`${number.format(total)}개 저장 · ${page.target === "ai-practice" ? "새로 추가된 순" : "최신순"}`); } })
      .on("#range-summary", { element(element) { element.setInnerContent(payload.posts.length ? `최근 글 1–${payload.posts.length}개 표시` : "표시할 글이 없습니다."); } });
    if (page.kind === "mixed") {
      // Match the mixed table's source-before-subject order before JS hydrates.
      rewriter.on("#board-header-row", { element(element) {
        element.setInnerContent('<span class="board-cell cell-number" id="number-column-label" role="columnheader">번호</span><span class="board-cell cell-source" id="source-column-label" role="columnheader">소속</span><span class="board-cell cell-subject" id="subject-column-label" role="columnheader">말머리/주제</span><span class="board-cell cell-title" id="title-column-label" role="columnheader">제목</span><span class="board-cell cell-upvotes" id="upvotes-column-label" role="columnheader">추천</span><span class="board-cell cell-date" id="date-column-label" role="columnheader">작성일</span><span class="board-cell cell-feedback" id="feedback-column-label" role="columnheader">평가</span><span class="board-cell cell-favorite" id="favorite-column-label" role="columnheader" aria-label="즐겨찾기"><span aria-hidden="true">☆</span></span>', { html: true });
      } });
    } else if (page.kind === "article") {
      rewriter.on("#subject-column-label", { element(element) { element.setInnerContent(page.target === "ai-practice" ? "말머리" : "주제"); } })
        .on("#date-column-label", { element(element) { element.setInnerContent("발행일"); } });
    }
  } else if (page.status >= 400) {
    const message = page.status === 404 ? "요청한 아카이브를 찾을 수 없습니다. 위의 탭에서 공개 목록을 선택해 주세요." : "목록을 잠시 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.";
    rewriter.on("#posts", { element(element) { element.setInnerContent(`<div class="board-state" role="row"><span role="cell">${message}</span></div>`, { html: true }); } })
      .on("#result-count", { element(element) { element.setInnerContent(message); } });
  }
  return rewriter.transform(response);
}
