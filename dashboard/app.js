import { ARCHIVE_PATHS, DEFAULT_TARGET, TRACKING_QUERY_KEYS, archivePeriod, archiveTargetFromUrl, communityPostTime, koreanArchiveDate } from "./archive-routes.js";
import { browserStore, introPreference, readingHistory } from "./reading.js";

const ORIGIN = "https://todaycommunity.chiment.kr";
const ALL_TARGET = "all";
const FAVORITES_TARGET = "favorites";
const AI_PRACTICE_TARGET = "ai-practice";
const AI_PRACTICE_SUBJECTS = Object.freeze(["생활 비서", "프로젝트 운영", "모델 협의"]);
const AI_PRACTICE_MOBILE_SUBJECTS = Object.freeze({
  "생활 비서": "비서", "프로젝트 운영": "플젝", "모델 협의": "협의",
});
const FAVORITES_ARCHIVE = Object.freeze({
  archive_key: FAVORITES_TARGET, display_name: "즐겨찾기", content_kind: "mixed",
  description: "시크릿 사용자들이 함께 저장한 글 · 최근 저장순", display_order: 110,
});
const TARGET_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SOURCE_DESCRIPTION =
  "선별한 글의 제목과 원문 링크를 볼 수 있습니다.";
const LIST_ONLY_DESCRIPTION =
  "목록에서 글의 제목과 원문 링크를 확인할 수 있습니다.";
const ARCHIVE_TAB_LABELS = Object.freeze({
  "dcinside-singularity": "특이점이 온다 갤",
  "dcinside-agent-stack": "AI 활용 갤",
  "fmkorea-munich": "Bayern Munich",
  "game-news": "게임 뉴스",
  "ai-practice": "AI 실전",
  all: "모두",
});
const ARCHIVE_MASTHEAD_DESCRIPTIONS = Object.freeze({
  "dcinside-singularity": "디시인사이드 특이점이 온다 갤러리 (특갤) 실시간 인기글 모음.",
  "dcinside-agent-stack": "디시인사이드 AI 활용 갤러리 (에활갤) 실시간 인기글 모음.",
  "fmkorea-munich": "에펨코리아 바이에른 뮌헨 관련 실시간 인기글 모음.",
  "game-news": "게임 신작·개발·인터뷰와 업계 동향을 모은 게임 뉴스.",
  "ai-practice": "AI를 실제 업무와 일상에 적용한 구축·운영 사례 모음.",
  all: "모든 공개 아카이브의 글을 최신순으로 모았습니다.",
});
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
const ARCHIVE_ROW_LABELS = Object.freeze({
  "dcinside-singularity": "특이점",
  "dcinside-agent-stack": "AI활용",
  "fmkorea-munich": "Bayern",
  "game-news": "게임뉴스",
  "ai-practice": "AI실전",
});
const ARCHIVE_SITE_LINKS = Object.freeze({
  "dcinside-singularity": "https://gall.dcinside.com/mgallery/board/lists/?id=thesingularity",
  "dcinside-agent-stack": "https://gall.dcinside.com/mgallery/board/lists/?id=ai_utilize",
  "fmkorea-munich": "https://www.fmkorea.com/index.php?mid=football_world&category=853073246",
});
const FALLBACK_ARCHIVES = Object.freeze([
  {
    archive_key: "dcinside-singularity",
    display_name: "특이점이 온다",
    description: "디시인사이드 특이점이 온다 갤러리 인기글",
    content_kind: "community",
    display_order: 10,
  },
  {
    archive_key: "dcinside-agent-stack",
    display_name: "AI 활용",
    description: "디시인사이드 AI 활용 갤러리 인기글",
    content_kind: "community",
    display_order: 20,
  },
  {
    archive_key: "fmkorea-munich",
    display_name: "뮌헨",
    description: "에펨코리아의 뮌헨 관련 인기글",
    content_kind: "community",
    display_order: 30,
  },
  {
    archive_key: "game-news",
    display_name: "게임 뉴스",
    description: "게임 신작, 인터뷰와 업계 동향 기사",
    content_kind: "article",
    display_order: 40,
  },
  {
    archive_key: AI_PRACTICE_TARGET,
    display_name: "AI 실전",
    description: "AI 생활 비서·프로젝트 운영·모델 협의의 실전 경험과 참고자료",
    content_kind: "article",
    display_order: 45,
  },
  {
    archive_key: ALL_TARGET,
    display_name: "모두",
    description: "모든 공개 아카이브의 글",
    content_kind: "mixed",
    display_order: 100,
  },
]);
const DEFAULT_STATE = Object.freeze({
  search: "",
  subject: "",
  material: "",
  period: null,
  topicId: 0,
  minUpvotes: 0,
  minComments: 0,
  sortBy: "created_at",
  page: 1,
  pageSize: 30,
  cursor: "",
  rankJump: false,
});
const VALID_SORTS = new Set(["created_at", "first_published_at", "added", "upvotes", "comments"]);
const VALID_PAGE_SIZES = new Set([20, 30, 50, 100]);
const AI_MATERIALS = new Set(["experience", "reference", "no-issues"]);
const DESKTOP_SUBJECT_PREVIEW_LENGTH = 5;
const MOBILE_SUBJECT_PREVIEW_LENGTH = 5;
const ARTICLE_SOURCE_LABELS = Object.freeze({
  inven: "inv",
  thisisgame: "tig",
});
const ARTICLE_SUBJECT_LABELS = Object.freeze({
  business: "biz",
  development: "dev",
  platform: "store",
  release: "launch",
  technology: "tech",
  other: "etc",
});
const PAGE_WINDOW_RADIUS = 3;
const COMPACT_TOPIC_PANEL_QUERY = "(max-width: 1759px)";
const FEEDBACK_KEY_PATTERN = /^[a-f0-9]{32}$/;
const FEEDBACK_RATINGS = Object.freeze([
  { level: 2, icon: "👍👍", label: "아주 흥미있음" },
  { level: 1, icon: "👍", label: "흥미는 있음" },
  { level: -1, icon: "👎", label: "별로 관심 없음" },
  { level: -2, icon: "👎👎", label: "아주 관심 없음" },
]);
const subjectSegmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter("ko", { granularity: "grapheme" })
  : null;

const state = {
  ...DEFAULT_STATE,
  target: DEFAULT_TARGET,
  archive: null,
  dataSource: "unknown",
  activeRequest: null,
  filterTimer: null,
  initializingFilters: false,
  filtersEdited: false,
  focusPageContentAfterLoad: false,
  focusArchiveTabAfterLoad: false,
  focusTopicAfterLoad: false,
  topicPanelExpanded: true,
  feedbackSession: null,
  feedbackSessionPromise: null,
  feedbackByPost: new Map(),
  feedbackReady: false,
  pendingFeedback: new Set(),
  favorites: new Map(),
  pendingFavorites: new Set(),
  favoritesRevision: 0,
  feedbackDialogPost: null,
  feedbackDialogTrigger: null,
  dcExcludedView: null,
  aiCriteriaRequestId: 0,
  aiCriteriaController: null,
  aiCriteriaSession: null,
  preferenceDocument: {
    content: "",
    version: 0,
    updatedAt: null,
    maxLength: 1000,
    loaded: false,
  },
  preferenceSaving: false,
  archiveFilterLoaded: false,
  excludedArchiveKeys: new Set(),
  archiveFilterSaveRevision: 0,
  archiveFilterSaveQueue: Promise.resolve(),
  archiveFilterSaveState: "idle",
  archiveFilterSaveMessage: "",
  pendingArchiveFilterSave: false,
  undoAction: null,
  toastTimer: null,
};

const elements = {
  intro: document.querySelector("#archive-intro"),
  introToggle: document.querySelector("#intro-toggle"),
  readingSummary: document.querySelector("#reading-summary"),
  addedOrder: document.querySelector("#added-order"),
  aiMaterial: document.querySelector("#ai-material"),
  sortAddedOption: document.querySelector('#sort-select option[value="added"]'),
  filterToggleLabel: document.querySelector("#filter-toggle-label"),
  archiveTabs: document.querySelector("#archive-tabs"),
  sourceDescription: document.querySelector("#source-description"),
  summaryTotal: document.querySelector("#summary-total"),
  summaryLatest: document.querySelector("#summary-latest"),
  refreshList: document.querySelector("#refresh-list"),
  refreshNote: document.querySelector("#refresh-note"),
  runCount: document.querySelector("#run-count"),
  runsOpen: document.querySelector("#runs-open"),
  runsClose: document.querySelector("#runs-close"),
  runsDrawer: document.querySelector("#runs-drawer"),
  runs: document.querySelector("#runs"),
  archiveTitle: document.querySelector("#archive-title"),
  archiveSiteLink: document.querySelector("#archive-site-link"),
  board: document.querySelector("#archive-board"),
  boardHeaderRow: document.querySelector("#board-header-row"),
  numberColumnLabel: document.querySelector("#number-column-label"),
  posts: document.querySelector("#posts"),
  resultCount: document.querySelector("#result-count"),
  rangeSummary: document.querySelector("#range-summary"),
  pagination: document.querySelector("#pagination"),
  dataNotice: document.querySelector("#data-notice"),
  filterShell: document.querySelector("#filter-shell"),
  filterToggle: document.querySelector("#filter-toggle"),
  filterToggleState: document.querySelector(".filter-toggle-state"),
  searchInput: document.querySelector("#search-input"),
  subjectSelect: document.querySelector("#subject-select"),
  subjectFilterLabel: document.querySelector("#subject-filter-label"),
  subjectColumnLabel: document.querySelector("#subject-column-label"),
  sourceColumnLabel: document.querySelector("#source-column-label"),
  titleColumnLabel: document.querySelector("#title-column-label"),
  upvotesColumnLabel: document.querySelector("#upvotes-column-label"),
  dateColumnLabel: document.querySelector("#date-column-label"),
  feedbackColumnLabel: document.querySelector("#feedback-column-label"),
  favoriteColumnLabel: document.querySelector("#favorite-column-label"),
  upvotesInput: document.querySelector("#upvotes-input"),
  commentsInput: document.querySelector("#comments-input"),
  sortSelect: document.querySelector("#sort-select"),
  sortCreatedOption: document.querySelector('#sort-select option[value="created_at"]'),
  sortFirstPublishedOption: document.querySelector('#sort-select option[value="first_published_at"]'),
  sortUpvotesOption: document.querySelector('#sort-select option[value="upvotes"]'),
  sortCommentsOption: document.querySelector('#sort-select option[value="comments"]'),
  pageSizeSelect: document.querySelector("#page-size-select"),
  filterForm: document.querySelector("#filter-form"),
  periodFrom: document.querySelector("#period-from"),
  periodTo: document.querySelector("#period-to"),
  periodApply: document.querySelector("#period-apply"),
  periodPresets: document.querySelector("#period-presets"),
  periodClear: document.querySelector("#period-clear"),
  periodChip: document.querySelector("#period-chip"),
  periodHint: document.querySelector("#period-hint"),
  periodError: document.querySelector("#period-error"),
  archiveFilter: document.querySelector("#archive-filter"),
  archiveFilterOptions: document.querySelector("#archive-filter-options"),
  archiveFilterStatus: document.querySelector("#archive-filter-status"),
  topicPanel: document.querySelector("#topic-panel"),
  topicPanelTitle: document.querySelector("#topic-panel-title"),
  topicPanelToggle: document.querySelector("#topic-panel-toggle"),
  topicPanelToggleState: document.querySelector("#topic-panel-toggle-state"),
  topicPanelContent: document.querySelector("#topic-panel-content"),
  topicClear: document.querySelector("#topic-clear"),
  topicList: document.querySelector("#topic-list"),
  topicEmpty: document.querySelector("#topic-empty"),
  topicPanelMeta: document.querySelector("#topic-panel-meta"),
  topicPanelScope: document.querySelector("#topic-panel-scope"),
  gameNewsTools: document.querySelector("#game-news-tools"),
  dcRulesTools: document.querySelector("#dc-rules-tools"),
  dcExcludedOpen: document.querySelector("#dc-excluded-open"),
  dcExcludedDialog: document.querySelector("#dc-excluded-dialog"),
  dcExcludedClose: document.querySelector("#dc-excluded-close"),
  dcExcludedList: document.querySelector("#dc-excluded-list"),
  dcExcludedStatus: document.querySelector("#dc-excluded-status"),
  dcExcludedMore: document.querySelector("#dc-excluded-more"),
  aiCriteriaTools: document.querySelector("#ai-criteria-tools"),
  aiCriteriaOpen: document.querySelector("#ai-criteria-open"),
  aiCriteriaDialog: document.querySelector("#ai-criteria-dialog"),
  aiCriteriaClose: document.querySelector("#ai-criteria-close"),
  aiCriteriaStatus: document.querySelector("#ai-criteria-status"),
  aiCriteriaMeta: document.querySelector("#ai-criteria-meta"),
  aiCriteriaDocument: document.querySelector("#ai-criteria-document"),
  rulesOpen: document.querySelector("#rules-open"),
  rulesDialog: document.querySelector("#rules-dialog"),
  rulesClose: document.querySelector("#rules-close"),
  preferenceForm: document.querySelector("#preference-form"),
  preferenceDocument: document.querySelector("#preference-document"),
  preferenceUpdated: document.querySelector("#preference-updated"),
  preferenceCount: document.querySelector("#preference-count"),
  preferenceClear: document.querySelector("#preference-clear"),
  preferenceReset: document.querySelector("#preference-reset"),
  preferenceSave: document.querySelector("#preference-save"),
  rulesStatus: document.querySelector("#rules-status"),
  hiddenOpen: document.querySelector("#hidden-open"),
  hiddenCount: document.querySelector("#hidden-count"),
  hiddenDialog: document.querySelector("#hidden-dialog"),
  hiddenClose: document.querySelector("#hidden-close"),
  hiddenStatus: document.querySelector("#hidden-status"),
  hiddenList: document.querySelector("#hidden-list"),
  feedbackDialog: document.querySelector("#feedback-dialog"),
  feedbackDialogClose: document.querySelector("#feedback-dialog-close"),
  feedbackArticleTitle: document.querySelector("#feedback-article-title"),
  feedbackDialogToolbar: document.querySelector("#feedback-dialog-toolbar"),
  feedbackToast: document.querySelector("#feedback-toast"),
  feedbackToastMessage: document.querySelector("#feedback-toast-message"),
  feedbackUndo: document.querySelector("#feedback-undo"),
};

const numberFormatter = new Intl.NumberFormat("ko-KR");
const dateTimeFormatter = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

let reading = null;

function showReadingStatus(link, status) {
  const label = link.dataset.originalLabel || link.getAttribute("aria-label") || link.textContent;
  link.dataset.originalLabel = label;
  const description = status === "new" ? "지난 방문 이후 새로 수집" : status === "opened" ? "열어 본 글" : "";
  link.dataset.reading = status;
  link.setAttribute("aria-label", description ? `${description}, ${label}` : label);
}

function updateReadingSummary() {
  const count = elements.posts.querySelectorAll('a.post-title-content[data-reading="new"]').length;
  elements.readingSummary.hidden = count === 0;
  elements.readingSummary.textContent = count ? `새 글 ${count}개` : "";
}

function refreshReadingStatus() {
  if (!reading) return;
  const items = new Map((state.archive?.posts || []).map(post => [post.post_id, post]));
  for (const link of elements.posts.querySelectorAll("a.post-title-content[data-open-post]")) {
    const post = items.get(Number(link.dataset.openPost));
    if (post) showReadingStatus(link, reading.status(state.target, post));
  }
  updateReadingSummary();
  refreshArrivalHint();
  for (const tab of elements.archiveTabs.querySelectorAll("[data-board-key]")) {
    const key = tab.dataset.boardKey;
    renderTabGrowth(tab, state.archive?.archives?.find(row => row.archive_key === key));
  }
}

function bindReadingControls() {
  const store = browserStore();
  reading = readingHistory(store);
  const expand = expanded => {
    elements.intro.dataset.expanded = String(expanded);
    elements.introToggle.setAttribute("aria-expanded", String(expanded));
    elements.introToggle.textContent = expanded ? "안내 접기" : "안내 펼치기";
  };
  expand(introPreference(store));
  elements.introToggle.hidden = false;
  elements.introToggle.addEventListener("click", () => {
    const expanded = elements.intro.dataset.expanded !== "true";
    expand(expanded);
    introPreference(store, expanded);
  });
  function recordOpen(event) {
    if (event.defaultPrevented || event.button !== (event.type === "auxclick" ? 1 : 0)) return;
    const link = event.target.closest?.("a[data-open-post][href]");
    if (!link) return;
    const id = Number(link.dataset.openPost);
    if (!Number.isSafeInteger(id) || id < 1) return;
    reading.open(id);
    refreshReadingStatus();
  }
  document.addEventListener("click", recordOpen);
  document.addEventListener("auxclick", recordOpen);
  window.addEventListener("storage", event => {
    if (reading.sync(event.key)) refreshReadingStatus();
  });
  let midnight;
  function refreshPostTimes() {
    window.clearTimeout(midnight);
    if (document.hidden) return;
    const now = Date.now();
    const today = koreanArchiveDate(now);
    for (const time of elements.posts.querySelectorAll("time.post-clock")) {
      const stamp = time.dateTime;
      time.textContent = stamp.length > 10 && stamp.startsWith(today)
        ? stamp.slice(11, 16) : stamp.slice(5, 10).replace("-", ".");
    }
    const tomorrow = Date.parse(today + "T00:00:00+09:00") + 86_400_000;
    midnight = window.setTimeout(refreshPostTimes, tomorrow - now + 100);
  }
  refreshPostTimes();
  document.addEventListener("visibilitychange", refreshPostTimes);
  window.addEventListener("pageshow", event => {
    if (event.persisted) {
      refreshPostTimes();
      reading.sync(null);
      refreshReadingStatus();
      expand(introPreference(store));
    }
  });
}

async function initialize() {
  state.initializingFilters = true;
  hydrateStateFromUrl();
  normalizeContentState();
  applyContentKindMode();
  writeStateToControls();
  setFiltersExpanded(false);
  syncTopicPanelForViewport();
  bindEvents();
  try {
    const session = await ensureFeedbackSession();
    window.tcAnalytics?.setSession(session);
    initializeGuestBanner(session);
  } catch {
    state.feedbackSession = {
      authentication: "guest",
      actor: null,
      capabilities: {
        rate: false,
        hide: false,
        manage_rules: false,
        manage_auth: false,
      },
    };
  }
  if (hasSecretLinkSession() && !state.archiveFilterLoaded) {
    await loadArchiveFilterPreference();
  }
  if (state.target === FAVORITES_TARGET && !hasSecretLinkSession()) {
    Object.assign(state, DEFAULT_STATE, { target: DEFAULT_TARGET });
    syncStateToUrl();
  }
  // SSR controls are already interactive while identity and the saved tab
  // exclusions are loading. Fold early edits into the first authorized query.
  state.initializingFilters = false;
  if (state.filtersEdited) commitFilterControls({ readExclusions: false });
  applyContentKindMode();
  writeStateToControls();
  loadArchive();
}

let archiveCacheBypassUntil = 0;
const QUICK_PAGE_COUNT = 5;
let quickPageCursors = { key: "", expiresAt: 0, cursors: new Map([[1, ""]]), endPage: null };
let searchComposing = false;
let hiddenCountRequest = null;
let hiddenCountGeneration = 0;
let archiveBootstrapConsumed = false;
let archiveBootstrapSnapshot = null;
let lastLiveUrl = "";

function consumeArchiveBootstrap(bypassCache) {
  if (archiveBootstrapConsumed) return null;
  archiveBootstrapConsumed = true;
  const script = document.querySelector("#archive-bootstrap");
  if (!script?.textContent || bypassCache || state.target === FAVORITES_TARGET) return null;
  try {
    const bootstrap = JSON.parse(script.textContent);
    if (bootstrap?.version !== 1 || bootstrap.api_url !== buildApiUrl()
      || !Number.isFinite(bootstrap.expires_at)
      || bootstrap.payload?.target !== state.target || !Array.isArray(bootstrap.payload?.posts)
      || !FALLBACK_ARCHIVES.some(archive => archive.archive_key === state.target)) {
      return null;
    }
    return { payload: bootstrap.payload, cursor: state.cursor, apiUrl: bootstrap.api_url,
      fresh: bootstrap.expires_at > Date.now() };
  } catch {
    return null;
  }
}

function filteredArchiveRequest() {
  return hasActivePostFilters();
}

function archiveFilterKey() {
  return JSON.stringify([state.target, state.pageSize, state.search, state.subject,
    state.material, state.period, state.topicId, state.minUpvotes, state.minComments, state.sortBy, [...state.excludedArchiveKeys].sort()]);
}

function prepareQuickPageCursors(bypassCache) {
  const key = archiveFilterKey();
  if (bypassCache || quickPageCursors.key !== key || Date.now() >= quickPageCursors.expiresAt) {
    quickPageCursors = { key, expiresAt: Date.now() + 15_000, cursors: new Map([[1, ""]]), endPage: null };
  }
}

async function fetchArchivePage(controller, bypassCache) {
  if (state.target === FAVORITES_TARGET) {
    const params = new URLSearchParams();
    if (state.cursor) params.set("cursor", state.cursor);
    const payload = await fetchGameNewsJson(`/api/favorites?${params}`, { signal: controller.signal });
    return { payload, cursor: state.cursor };
  }
  prepareQuickPageCursors(bypassCache);
  const desiredPage = state.page;
  const filtered = filteredArchiveRequest();
  let page = state.page;
  let cursor = state.cursor;
  const walking = filtered && !cursor && page <= QUICK_PAGE_COUNT;
  if (walking) {
    page = Math.max(...[...quickPageCursors.cursors.keys()].filter(value => value <= desiredPage));
    cursor = quickPageCursors.cursors.get(page);
  }
  // Fresh APIs can advance to a quick number in one response. A page still
  // served by the old API during rollout may require up to five windows.
  for (let step = 0; step < QUICK_PAGE_COUNT; step += 1) {
    const seek = walking && page < desiredPage ? desiredPage : 0;
    const response = await fetch(buildApiUrl({ page, cursor, seek }), {
      cache: bypassCache ? "no-store" : "default",
      headers: { accept: "application/json", ...(bypassCache ? { "x-tc-refresh": "1" } : {}) },
      signal: controller.signal,
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({}));
      throw Object.assign(new Error(failure.error || `HTTP ${response.status}`), {
        inputError: response.status === 400,
        code: failure.code,
      });
    }
    const payload = await response.json();
    if (controller.signal.aborted) return null;
    const actualPage = normalizePositiveNumber(payload.pagination?.page, page);
    const nextCursor = String(payload.pagination?.next_cursor || "");
    const hasNext = Boolean(payload.pagination?.has_next && nextCursor);
    if (filtered) {
      const starts = payload.pagination?.seek_cursors;
      if (seek && starts && actualPage <= desiredPage) {
        for (let index = page + 1; index <= actualPage; index++) {
          if (typeof starts[index] === "string" && starts[index]) quickPageCursors.cursors.set(index, starts[index]);
        }
        cursor = starts[actualPage] || cursor;
      }
      // A Previous cursor points in the reverse direction. Never use it
      // as the starting point for a subsequent forward jump.
      if (walking && actualPage <= QUICK_PAGE_COUNT) quickPageCursors.cursors.set(actualPage, cursor);
      if (hasNext && actualPage < QUICK_PAGE_COUNT) quickPageCursors.cursors.set(actualPage + 1, nextCursor);
      if (!hasNext) quickPageCursors.endPage = actualPage;
    }
    if (!walking || actualPage >= desiredPage || !hasNext) return { payload, cursor };
    page = actualPage + 1;
    cursor = nextCursor;
  }
  throw new Error("Failed to reach the requested quick page.");
}

function archiveCacheBypassActive() {
  try {
    archiveCacheBypassUntil = Math.max(archiveCacheBypassUntil,
      Number(localStorage.getItem("tc-archive-refresh-until")) || 0);
  } catch { /* Storage may be unavailable; keep the current-tab expiry. */ }
  return Date.now() < archiveCacheBypassUntil;
}

function markArchiveChanged() {
  archiveCacheBypassUntil = Date.now() + 135_000;
  try {
    localStorage.setItem("tc-archive-refresh-until", String(archiveCacheBypassUntil));
  } catch { /* Current-tab navigation still bypasses stale responses. */ }
}

async function loadArchive({ refresh = false } = {}) {
  if (refresh && (state.activeRequest || state.initializingFilters || state.target === FAVORITES_TARGET)) return;
  if (elements.runsDrawer.open) elements.runsDrawer.close();
  runsController?.abort();
  if (state.activeRequest) {
    state.activeRequest.abort();
  }

  // Keep the document's 404 when the API would default or trim an invalid target.
  if (!Object.hasOwn(ARCHIVE_PATHS, state.target)) {
    state.activeRequest = null;
    state.archive = { posts: [], error: "요청한 아카이브를 찾을 수 없습니다." };
    state.dataSource = "unavailable";
    render();
    return;
  }

  const queryError = archiveSearchError(state.search);
  elements.searchInput.setCustomValidity(queryError);
  if (queryError) {
    state.activeRequest = null;
    if (!state.archive) {
      state.archive = { posts: [], error: queryError, input_error: true };
      state.dataSource = "unavailable";
    }
    render();
    setFiltersExpanded(true);
    elements.searchInput.reportValidity();
    return;
  }

  const controller = new AbortController();
  state.activeRequest = controller;
  const rankJump = state.rankJump && state.page > QUICK_PAGE_COUNT && !state.cursor && !filteredArchiveRequest();
  const bypassCache = archiveCacheBypassActive();
  const bootstrap = consumeArchiveBootstrap(bypassCache || refresh);
  if (bootstrap && !bootstrap.fresh) archiveBootstrapSnapshot = bootstrap;
  // A manual refresh is a read of this exact public view. Preserve the
  // displayed rows while it runs, without persisting a page or reusing
  // it after a visibility change, a private visit, or a different query.
  const keepView = refresh && !bypassCache && !rankJump && state.dataSource === "live" &&
    lastLiveUrl === buildApiUrl() && state.archive?.target === state.target;
  if (keepView) {
    archiveBootstrapSnapshot = { apiUrl: lastLiveUrl, payload: state.archive };
  }
  lastLiveUrl = "";
  // A displayed snapshot is not a fresh cache entry: always revalidate it.
  // Drop it on navigation or visibility changes so it cannot show hidden posts
  // or results belonging to a different filter, page, or private archive.
  if (bypassCache || archiveBootstrapSnapshot?.apiUrl !== buildApiUrl()) archiveBootstrapSnapshot = null;
  const snapshot = archiveBootstrapSnapshot;
  if (snapshot) {
    state.archive = withArchiveCatalog(snapshot.payload);
    state.dataSource = "refreshing";
    // Leave the list in place, including open summaries and feedback.
    // Rendering an intermediate copy would also reload personal ratings.
    if (keepView) elements.board.setAttribute("aria-busy", "true");
    else render();
  } else if (!bootstrap) {
    renderLoadingState();
  }

  try {
    const favoritesRevision = state.favoritesRevision;
    const loaded = bootstrap?.fresh ? bootstrap : await fetchArchivePage(controller, bypassCache || refresh);
    if (!loaded || controller.signal.aborted) return;
    const { payload, cursor } = loaded;
    if (state.cursor !== cursor) {
      state.cursor = cursor;
      syncStateToUrl();
    }

    state.archive = withArchiveCatalog(payload);
    state.dataSource = "live";
    archiveBootstrapSnapshot = null;
    if (reading && state.target !== FAVORITES_TARGET && !filteredArchiveRequest() &&
        [defaultSortForTarget(), "added"].includes(state.sortBy) && Number(payload.pagination?.page) === 1) {
      reading.observe(state.target, payload.posts || [], state.archive.archives, state.sortBy,
        payload.summary?.arrival_heads);
    }

    if (hasSecretLinkSession()) {
      if (payload.target === FAVORITES_TARGET && favoritesRevision === state.favoritesRevision) {
        // The authenticated list itself already provides saved state; avoid a duplicate request.
        for (const post of payload.posts || []) {
          if (!state.pendingFavorites.has(post.post_id)) state.favorites.set(post.post_id, true);
        }
      } else {
        await loadFavoritesState(payload.posts || [], controller.signal);
      }
      if (controller.signal.aborted) return;
    }

    const responseTarget = normalizeTarget(payload.target);
    if (responseTarget && responseTarget !== state.target) {
      state.target = responseTarget;
      syncStateToUrl();
    }

    const currentPage = normalizePositiveNumber(payload.pagination?.page, state.page);
    if (currentPage !== state.page) {
      if (state.page === Number.MAX_SAFE_INTEGER && payload.pagination?.rank_jump) {
        state.rankJump = currentPage > QUICK_PAGE_COUNT;
      }
      state.page = currentPage;
      syncStateToUrl();
    }

    if (state.target !== FAVORITES_TARGET) lastLiveUrl = buildApiUrl();
    render();
    if (refresh) return true;
  } catch (error) {
    if (error.name === "AbortError" || controller.signal.aborted) {
      return;
    }
    if (state.target === FAVORITES_TARGET && error.status === 401) {
      loseFavoriteAccess();
      return;
    }

    const fallback = window.__TODAY_COMMUNITY_ARCHIVE__;
    if (!rankJump && snapshot && !error.inputError && !archiveCacheBypassActive()) {
      state.archive = withArchiveCatalog(snapshot.payload);
      state.dataSource = "stale";
    } else if (!rankJump && state.target !== FAVORITES_TARGET && !error.inputError
        && fallback && (!fallback.target || fallback.target === state.target)) {
      state.archive = withArchiveCatalog(fallback);
      state.dataSource = "fallback";
    } else {
      state.archive = {
        target: state.target,
        archives: FALLBACK_ARCHIVES,
        archive: findArchive(FALLBACK_ARCHIVES, state.target),
        sources: [],
        source: null,
        summary: { total_posts: 0, filtered_posts: 0, recent_runs: 0 },
        runs: [],
        posts: [],
        error: error.code === "rank_jump_unavailable" || error.inputError || state.target === FAVORITES_TARGET
          ? error.message : rankJump ? "페이지를 불러오지 못했습니다." : "라이브 데이터와 로컬 스냅샷을 모두 읽지 못했습니다.",
        input_error: Boolean(error.inputError),
        rank_jump_error: rankJump,
      };
      state.dataSource = "unavailable";
    }
    render();
  } finally {
    if (state.activeRequest === controller) {
      state.activeRequest = null;
    }
  }
}

function buildApiUrl({ page = state.page, cursor = state.cursor, seek = 0 } = {}) {
  const params = new URLSearchParams({
    target: state.target,
    page: String(page),
    page_size: String(state.pageSize),
    min_upvotes: String(state.minUpvotes),
    min_comments: String(state.minComments),
    sort: state.sortBy,
    view: "list",
  });

  if (state.search) {
    params.set("q", state.search);
  }
  if (state.subject) {
    params.set("subject", state.subject);
  }
  if (state.target === AI_PRACTICE_TARGET && state.material) params.set("material", state.material);
  if (state.period?.from) params.set("from", state.period.from);
  if (state.period?.to) params.set("to", state.period.to);
  if (state.topicId > 0) {
    params.set("topic", String(state.topicId));
  }
  if (cursor) {
    params.set("cursor", cursor);
  }
  if (seek) params.set("seek", String(seek));
  if (state.rankJump && !cursor && page > QUICK_PAGE_COUNT && !filteredArchiveRequest()) params.set("jump", "1");
  if (canUseArchiveFilter()) {
    for (const archiveKey of [...state.excludedArchiveKeys].sort()) {
      params.append("exclude_archive", archiveKey);
    }
  }
  return `/api/archive?${params.toString()}`;
}

function withArchiveCatalog(payload) {
  const archives = Array.isArray(payload?.archives) && payload.archives.length
    ? payload.archives
    : FALLBACK_ARCHIVES;
  const target = normalizeTarget(payload?.target) || state.target;
  const sources = Array.isArray(payload?.sources)
    ? payload.sources
    : payload?.source
      ? [payload.source]
      : [];

  return {
    ...payload,
    target,
    archives,
    archive: payload?.archive || findArchive(archives, target),
    sources,
    source: payload?.source || sources[0] || null,
  };
}

function getAvailableArchives() {
  const archives = Array.isArray(state.archive?.archives) && state.archive.archives.length
    ? state.archive.archives
    : FALLBACK_ARCHIVES;
  const available = archives.filter(archive => archive.archive_key !== FAVORITES_TARGET);
  if (hasSecretLinkSession()) available.push(FAVORITES_ARCHIVE);
  return available.sort((left, right) => {
    const orderDifference =
      normalizeNonNegativeNumber(left?.display_order, 0) -
      normalizeNonNegativeNumber(right?.display_order, 0);
    return orderDifference || String(left?.archive_key || "").localeCompare(
      String(right?.archive_key || "")
    );
  });
}

function getCurrentArchive() {
  if (state.target === FAVORITES_TARGET) return FAVORITES_ARCHIVE;
  const candidate = state.archive?.archive;
  if (candidate?.archive_key === state.target) {
    return candidate;
  }
  return findArchive(getAvailableArchives(), state.target);
}

function isArticleArchive() {
  return (
    state.target === "game-news" ||
    getCurrentArchive()?.content_kind === "article"
  );
}

function isMixedArchive() {
  return state.target === ALL_TARGET || state.target === FAVORITES_TARGET || getCurrentArchive()?.content_kind === "mixed";
}

function isGameNewsPost(post) {
  return post?.archive_key === "game-news";
}

function isAiPracticePost(post) {
  return post?.archive_key === AI_PRACTICE_TARGET;
}

function isArticlePost(post) {
  return isGameNewsPost(post) || isAiPracticePost(post);
}

function hasActivePostFilters() {
  return Boolean(
    state.search ||
    state.subject ||
    state.material ||
    state.period ||
    state.topicId > 0 ||
    state.minUpvotes > 0 ||
    state.minComments > 0
  );
}

function hasSecretLinkSession() {
  return state.feedbackSession?.authentication === "authenticated";
}

function canUseArchiveFilter() {
  return (
    state.target === ALL_TARGET &&
    hasSecretLinkSession() &&
    state.archiveFilterLoaded
  );
}

function defaultSortForTarget(target = state.target) {
  return target === AI_PRACTICE_TARGET ? "first_published_at" : "created_at";
}

function normalizeContentState() {
  if (state.period) state.sortBy = defaultSortForTarget();
  if (state.target !== AI_PRACTICE_TARGET || !AI_MATERIALS.has(state.material)) state.material = "";
  if (state.target !== AI_PRACTICE_TARGET && state.sortBy === "first_published_at") {
    state.sortBy = "created_at";
  }
  if (state.target === FAVORITES_TARGET) {
    const { page, cursor } = state;
    Object.assign(state, DEFAULT_STATE, { page, cursor });
    return;
  }
  if (isMixedArchive()) {
    state.topicId = 0;
    return;
  }
  if (!isArticleArchive()) {
    return;
  }
  state.minUpvotes = 0;
  state.minComments = 0;
  if (state.sortBy !== "added" || state.target === AI_PRACTICE_TARGET) state.sortBy = defaultSortForTarget();
  state.topicId = 0;
}

function syncPeriodSummary() {
  if (elements.periodChip) {
    const period = state.period;
    const ai = state.target === AI_PRACTICE_TARGET;
    elements.sortSelect.disabled = Boolean(period);
    elements.periodHint.textContent = ai
      ? "한국시간 첫 공개일 기준 · 하루만 찾으려면 두 날짜를 같게 입력하세요."
      : "기간을 적용하면 최신순으로 봅니다. 하루만 찾을 땐 두 날짜를 같게 입력하세요. (한국시간)";
    elements.periodChip.hidden = !period;
    if (period) {
      const label = period.from === period.to ? period.from
        : period.from && period.to ? `${period.from} ~ ${period.to}`
        : period.from ? `${period.from}부터` : `${period.to}까지`;
      elements.periodChip.textContent = `${label} ×`;
      elements.periodChip.setAttribute("aria-label", `${label} 기간 해제`);
      elements.sortSelect.value = defaultSortForTarget();
    }
  }
}

function syncAddedOrder() {
  syncPeriodSummary();
  if (elements.aiMaterial) {
    elements.aiMaterial.hidden = state.target !== AI_PRACTICE_TARGET;
    if (!state.filtersEdited) elements.aiMaterial.value = state.material;
  }
  const supported = !state.period && state.target !== AI_PRACTICE_TARGET && state.target !== FAVORITES_TARGET;
  if (elements.sortAddedOption) {
    elements.sortAddedOption.hidden = !supported;
    elements.sortAddedOption.disabled = !supported;
  }
  if (!elements.addedOrder) return;
  const active = state.sortBy === "added";
  elements.addedOrder.hidden = !supported;
  elements.addedOrder.setAttribute("aria-pressed", String(active));
  refreshArrivalHint();
}

function refreshArrivalHint() {
  const button = elements.addedOrder;
  if (!button) return;
  const more = Boolean(reading && !button.hidden && state.dataSource === "live" &&
    state.sortBy === "created_at" && state.page === 1 && !filteredArchiveRequest() &&
    reading.moreArrivals(state.archive?.archives?.find(row => row.archive_key === state.target)));
  button.setAttribute("data-more-arrivals", String(more));
  button.title = more ? "첫 화면 밖에도 추가된 글이 있을 수 있어요. 추가순으로 보기"
    : state.sortBy === "added" ? "최신순으로 돌아가기" : "작성일과 관계없이 최근 추가된 글부터 보기";
  button.setAttribute("aria-label", more ? "추가순, 첫 화면 밖에도 추가된 글이 있을 수 있어요" : "추가순");
}

function applyContentKindMode() {
  syncAddedOrder();
  elements.filterShell.hidden = state.target === FAVORITES_TARGET;
  elements.runsOpen.hidden = state.target === FAVORITES_TARGET;
  const articleMode = isArticleArchive();
  const mixedMode = isMixedArchive();
  const authentication = ["authenticated", "admin"].includes(
    state.feedbackSession?.authentication
  )
    ? state.feedbackSession.authentication
    : "guest";
  const canUseFeedback = Boolean(state.feedbackSession?.capabilities?.rate);
  document.body.dataset.contentKind = mixedMode
    ? "mixed"
    : articleMode
      ? "article"
      : "community";
  document.body.dataset.authState = authentication;
  document.body.dataset.archiveKey = state.target;
  elements.board.setAttribute(
    "aria-label",
    mixedMode
      ? "모든 아카이브의 저장 글"
      : state.target === AI_PRACTICE_TARGET
        ? "저장된 AI 실전 활용 글"
        : articleMode
          ? "저장된 게임 기사"
          : "저장된 커뮤니티 글"
  );
  elements.gameNewsTools.hidden = state.target !== "game-news" || !canUseFeedback;
  elements.dcRulesTools.hidden = !["dcinside-singularity", "dcinside-agent-stack"].includes(state.target)
    || !state.feedbackSession?.capabilities?.manage_rules;
  if (state.dcExcludedView && (elements.dcRulesTools.hidden
      || state.dcExcludedView.target !== state.target || state.dcExcludedView.session !== state.feedbackSession)) {
    closeDcExcludedDialog();
  }
  elements.aiCriteriaTools.hidden = !canReadAiCriteria();
  if (!canReadAiCriteria()
      || (state.aiCriteriaSession && state.aiCriteriaSession !== state.feedbackSession)) {
    closeAiCriteriaDialog();
  }
  elements.searchInput.placeholder = state.target === AI_PRACTICE_TARGET
    ? "한국어 제목 또는 원제를 입력하세요" : "찾을 제목을 입력하세요";

  if (elements.subjectFilterLabel) {
    elements.subjectFilterLabel.textContent = mixedMode
      ? "말머리/주제"
      : articleMode && state.target !== AI_PRACTICE_TARGET
        ? "주제"
        : "말머리";
  }
  if (elements.subjectColumnLabel) {
    elements.subjectColumnLabel.textContent = mixedMode
      ? "분류"
      : articleMode && state.target !== AI_PRACTICE_TARGET
        ? "주제"
        : "말머리";
  }
  if (elements.sourceColumnLabel) {
    elements.sourceColumnLabel.textContent = mixedMode ? "소속" : "출처";
  }
  if (elements.dateColumnLabel) {
    elements.dateColumnLabel.textContent = articleMode ? "발행일" : "작성일";
  }
  for (const option of [elements.sortUpvotesOption, elements.sortCommentsOption]) {
    if (option) {
      option.hidden = articleMode;
      option.disabled = articleMode;
    }
  }
  const aiPractice = state.target === AI_PRACTICE_TARGET;
  elements.sortCreatedOption.hidden = aiPractice;
  elements.sortCreatedOption.disabled = aiPractice;
  elements.sortFirstPublishedOption.hidden = !aiPractice;
  elements.sortFirstPublishedOption.disabled = !aiPractice;
  if (articleMode) {
    elements.upvotesInput.value = "0";
    elements.commentsInput.value = "0";
    elements.sortSelect.value = state.sortBy === "added" && !aiPractice ? "added" : defaultSortForTarget();
  }
  renderColumnHeaders(mixedMode);
}

function renderColumnHeaders(mixedMode) {
  if (!elements.boardHeaderRow) {
    return;
  }
  const orderedHeaders = mixedMode
    ? [
        elements.numberColumnLabel,
        elements.sourceColumnLabel,
        elements.subjectColumnLabel,
        elements.titleColumnLabel,
        elements.upvotesColumnLabel,
        elements.dateColumnLabel,
        elements.feedbackColumnLabel,
      ]
    : [
        elements.numberColumnLabel,
        elements.subjectColumnLabel,
        elements.sourceColumnLabel,
        elements.titleColumnLabel,
        elements.upvotesColumnLabel,
        elements.dateColumnLabel,
        elements.feedbackColumnLabel,
      ];
  elements.boardHeaderRow.append(...[...orderedHeaders, elements.favoriteColumnLabel].filter(Boolean));
}

function getCurrentSources() {
  return Array.isArray(state.archive?.sources) ? state.archive.sources : [];
}

function findArchive(archives, target) {
  return Array.isArray(archives)
    ? archives.find((archive) => archive?.archive_key === target) || null
    : null;
}

function applyArchiveFilterPreference(keys) {
  state.excludedArchiveKeys = normalizeArchiveFilterKeys(keys);
  state.archiveFilterLoaded = true;
  state.archiveFilterSaveState = "idle";
  state.archiveFilterSaveMessage = "";
}

async function loadArchiveFilterPreference() {
  state.archiveFilterLoaded = false;
  state.excludedArchiveKeys = new Set();
  try {
    const payload = await fetchGameNewsJson("/api/auth/archive-filters");
    applyArchiveFilterPreference(payload?.excluded_archive_keys);
  } catch (error) {
    if (error.status === 401) {
      state.feedbackSession = {
        authentication: "guest",
        actor: null,
        capabilities: {
          rate: false,
          hide: false,
          manage_rules: false,
          manage_auth: false,
        },
      };
      return;
    }
    state.archiveFilterLoaded = true;
    state.archiveFilterSaveState = "error";
    state.archiveFilterSaveMessage = "저장된 탭 설정을 불러오지 못했습니다.";
  }
}

function normalizeArchiveFilterKeys(value) {
  const keys = new Set();
  if (!Array.isArray(value)) {
    return keys;
  }
  for (const rawKey of value) {
    const key = normalizeTarget(rawKey);
    if (key && key !== ALL_TARGET) {
      keys.add(key);
    }
  }
  return keys;
}

function getArchiveFilterArchives() {
  return getAvailableArchives().filter((archive) => {
    const key = normalizeTarget(archive?.archive_key);
    return key && key !== ALL_TARGET;
  });
}

function renderArchiveFilterControls() {
  const visible = canUseArchiveFilter();
  elements.archiveFilter.hidden = !visible;
  if (!visible) {
    elements.archiveFilterOptions.replaceChildren();
    delete elements.archiveFilterOptions.dataset.signature;
    elements.archiveFilterStatus.textContent = "";
    elements.archiveFilterStatus.removeAttribute("data-state");
    return;
  }

  const archives = getArchiveFilterArchives();
  const signature = archives.map((archive) => {
    const key = normalizeTarget(archive.archive_key);
    const label = ARCHIVE_TAB_LABELS[key] || String(archive.display_name || key);
    return `${key}:${label}`;
  }).join("|");
  const rebuild = elements.archiveFilterOptions.dataset.signature !== signature;
  if (rebuild) {
    const options = archives.map((archive) => {
      const key = normalizeTarget(archive.archive_key);
      const option = document.createElement("label");
      option.className = "archive-filter-option";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.name = "archive_filter";
      input.value = key;
      input.dataset.archiveFilterKey = key;
      const text = document.createElement("span");
      text.textContent = ARCHIVE_TAB_LABELS[key] || String(archive.display_name || key);
      option.append(input, text);
      return option;
    });
    elements.archiveFilterOptions.replaceChildren(...options);
    elements.archiveFilterOptions.dataset.signature = signature;
  }

  for (const input of elements.archiveFilterOptions.querySelectorAll(
    "input[data-archive-filter-key]"
  )) {
    const checked = !state.excludedArchiveKeys.has(input.dataset.archiveFilterKey);
    if (rebuild || !state.pendingArchiveFilterSave) input.checked = checked;
    input.defaultChecked = checked;
  }
  renderArchiveFilterStatus();
}

function renderArchiveFilterStatus() {
  const messages = {
    saving: "탭 설정을 저장하는 중입니다.",
    saved: "이 시크릿 링크에 저장했습니다.",
    error: state.archiveFilterSaveMessage || "탭 설정을 저장하지 못했습니다.",
  };
  elements.archiveFilterStatus.textContent = messages[state.archiveFilterSaveState]
    || "";
  if (state.archiveFilterSaveState === "error") {
    elements.archiveFilterStatus.dataset.state = "error";
  } else {
    elements.archiveFilterStatus.removeAttribute("data-state");
  }
}

function readArchiveFilterFromControls() {
  if (!canUseArchiveFilter()) {
    return;
  }
  const excludedArchiveKeys = new Set();
  for (const input of elements.archiveFilterOptions.querySelectorAll(
    "input[data-archive-filter-key]"
  )) {
    if (!input.checked) {
      excludedArchiveKeys.add(input.dataset.archiveFilterKey);
    }
  }
  state.excludedArchiveKeys = excludedArchiveKeys;
}

function queueArchiveFilterPreferenceSave() {
  if (!canUseArchiveFilter()) {
    return;
  }
  const revision = state.archiveFilterSaveRevision + 1;
  state.archiveFilterSaveRevision = revision;
  const excludedArchiveKeys = [...state.excludedArchiveKeys];
  state.archiveFilterSaveState = "saving";
  state.archiveFilterSaveMessage = "";
  renderArchiveFilterStatus();
  state.archiveFilterSaveQueue = state.archiveFilterSaveQueue
    .catch(() => undefined)
    .then(async () => {
      if (!hasSecretLinkSession()) {
        return;
      }
      try {
        const payload = await postAuthJson("/api/auth/archive-filters", {
          excluded_archive_keys: excludedArchiveKeys,
        });
        if (revision !== state.archiveFilterSaveRevision) {
          return;
        }
        state.excludedArchiveKeys = normalizeArchiveFilterKeys(
          payload?.excluded_archive_keys
        );
        state.archiveFilterSaveState = "saved";
        state.archiveFilterSaveMessage = "";
      } catch (error) {
        if (revision !== state.archiveFilterSaveRevision) {
          return;
        }
        if (error.status === 401) {
          state.feedbackSession = {
            authentication: "guest",
            actor: null,
            capabilities: {
              rate: false,
              hide: false,
              manage_rules: false,
              manage_auth: false,
            },
          };
          state.archiveFilterLoaded = false;
          applyContentKindMode();
          renderArchiveFilterControls();
          return;
        }
        state.archiveFilterSaveState = "error";
        state.archiveFilterSaveMessage = "탭 설정을 저장하지 못했습니다.";
      } finally {
        if (revision === state.archiveFilterSaveRevision && canUseArchiveFilter()) {
          renderArchiveFilterControls();
        }
      }
    });
}

function renderTabGrowth(tab, archive) {
  const label = tab.dataset.tabLabel;
  const grew = archive && archive.archive_key !== state.target && reading?.grew(archive);
  if (grew) {
    tab.dataset.growth = "true";
    tab.title = "지난 확인보다 공개 글이 늘었습니다";
    tab.setAttribute("aria-label", `${label}, ${tab.title}`);
  } else {
    delete tab.dataset.growth;
    tab.removeAttribute("title");
    tab.setAttribute("aria-label", label);
  }
}

function renderArchiveTabs() {
  const tabs = getAvailableArchives().map((archive) => {
    const key = normalizeTarget(archive?.archive_key);
    if (!key) {
      return null;
    }

    const tab = document.createElement("a");
    tab.className = "archive-tab";
    tab.setAttribute("role", "tab");
    tab.href = buildArchiveHref(key);
    tab.textContent = ARCHIVE_TAB_LABELS[key] || String(archive.display_name || key);
    const short = { "dcinside-singularity": "특갤", "dcinside-agent-stack": "에활갤",
      "fmkorea-munich": "뮌헨", "game-news": "게임", "ai-practice": "AI 실전" }[key];
    if (short) {
      tab.setAttribute("aria-label", tab.textContent.includes(short) ? tab.textContent : short + " · " + tab.textContent);
      tab.setAttribute("data-short", short);
      tab.dataset.boardKey = key;
      tab.dataset.tabLabel = tab.getAttribute("aria-label");
      renderTabGrowth(tab, archive);
    }
    tab.setAttribute("aria-controls", "archive-board");
    tab.setAttribute("aria-selected", String(key === state.target));
    tab.tabIndex = key === state.target ? 0 : -1;
    tab.addEventListener("click", (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey
        || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      selectArchive(key);
    });
    tab.addEventListener("keydown", handleArchiveTabKeydown);
    return tab;
  }).filter(Boolean);

  elements.archiveTabs.replaceChildren(...tabs);
  keepSelectedArchiveTabVisible();
}

function keepSelectedArchiveTabVisible() {
  const navigation = elements.archiveTabs.parentElement;
  const selected = elements.archiveTabs.querySelector('[role="tab"][aria-selected="true"]');
  if (!navigation || !selected) {
    return;
  }

  const visibleStart = navigation.scrollLeft;
  const visibleEnd = visibleStart + navigation.clientWidth;
  const selectedStart = selected.offsetLeft;
  const selectedEnd = selectedStart + selected.offsetWidth;
  if (selectedStart < visibleStart) {
    navigation.scrollLeft = selectedStart;
  } else if (selectedEnd > visibleEnd) {
    navigation.scrollLeft = selectedEnd - navigation.clientWidth;
  }
}

function buildArchiveHref(target) {
  return Object.hasOwn(ARCHIVE_PATHS, target) ? ARCHIVE_PATHS[target] : "/";
}

function handleArchiveTabKeydown(event) {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
    return;
  }

  const tabs = Array.from(elements.archiveTabs.querySelectorAll('[role="tab"]'));
  const currentIndex = tabs.indexOf(event.currentTarget);
  if (currentIndex < 0 || tabs.length === 0) {
    return;
  }

  event.preventDefault();
  let nextIndex;
  if (event.key === "Home") {
    nextIndex = 0;
  } else if (event.key === "End") {
    nextIndex = tabs.length - 1;
  } else {
    const direction = event.key === "ArrowRight" ? 1 : -1;
    nextIndex = (currentIndex + direction + tabs.length) % tabs.length;
  }

  tabs[nextIndex].focus();
  tabs[nextIndex].click();
}

function selectArchive(target) {
  const normalizedTarget = normalizeTarget(target);
  if (!normalizedTarget || (normalizedTarget === FAVORITES_TARGET && !hasSecretLinkSession())) {
    return;
  }

  cancelFilterUpdate();
  Object.assign(state, DEFAULT_STATE);
  state.target = normalizedTarget;
  state.sortBy = defaultSortForTarget();
  state.feedbackByPost.clear();
  state.feedbackReady = false;
  state.focusPageContentAfterLoad = false;
  state.focusArchiveTabAfterLoad = true;
  state.focusTopicAfterLoad = false;
  writeStateToControls();
  syncStateToUrl({ replace: false });
  renderArchiveTabs();
  return loadArchive();
}

function render() {
  normalizeContentState();
  applyContentKindMode();
  updatePageMetadata();
  const view = getViewModel();
  elements.board.setAttribute("aria-busy", String(state.dataSource === "refreshing"));
  renderArchiveTabs();
  renderArchiveFilterControls();
  renderSubjectOptions();
  renderSummary(view);
  renderTopicPanel();
  renderNotice();
  renderPosts(view.posts);
  if (state.target === "game-news" && state.feedbackSession?.capabilities?.rate) {
    void loadFeedbackState(view.posts);
  }
  renderResultStatus(view);
  if (reading) {
    const active = filteredArchiveRequest() || (state.excludedArchiveKeys.size > 0 && canUseArchiveFilter());
    elements.filterToggleLabel.textContent = active
      ? "검색·필터 적용 중" : "검색·필터";
    elements.resultCount.classList.toggle("is-duplicate-total", !active &&
      state.target !== AI_PRACTICE_TARGET && state.target !== FAVORITES_TARGET && !state.archive?.error);
    updateReadingSummary();
  }
  if (state.target === AI_PRACTICE_TARGET) elements.resultCount.textContent += " · 새로 추가된 순";
  renderPagination(view.pagination);
  restoreArchiveTabFocus();
  restorePageChangeFocus();
}

function getViewModel() {
  if (!["live", "refreshing", "stale"].includes(state.dataSource)) {
    return getLocalViewModel();
  }

  const summary = state.archive.summary || {};
  const posts = Array.isArray(state.archive.posts) ? state.archive.posts : [];
  const pagination = normalizePagination(
    state.archive.pagination,
    summary.filtered_posts,
    posts.length
  );
  const hasExactFilteredTotal = pagination.mode === "numbered";

  return {
    posts,
    totalPosts: normalizeNonNegativeNumber(summary.total_posts, posts.length),
    filteredPosts: hasExactFilteredTotal
      ? normalizeNonNegativeNumber(summary.filtered_posts, posts.length)
      : null,
    hasExactFilteredTotal,
    pagination,
  };
}

function getLocalViewModel() {
  const allPosts = Array.isArray(state.archive?.posts) ? state.archive.posts : [];
  const search = state.search.trim().toLocaleLowerCase("ko-KR");
  const filtered = [...allPosts]
    .filter((post) => {
      if (
        canUseArchiveFilter() &&
        state.excludedArchiveKeys.has(String(post?.archive_key || ""))
      ) {
        return false;
      }
      if (
        (state.minUpvotes > 0 &&
          normalizeSignedInteger(post.upvotes, 0) < state.minUpvotes) ||
        (state.minComments > 0 &&
          normalizeNonNegativeNumber(post.comments, 0) < state.minComments)
      ) {
        return false;
      }

      if (state.subject && normalizeSubject(post.subject) !== state.subject) {
        return false;
      }
      if (state.period) {
        const at = state.target === AI_PRACTICE_TARGET ? post.first_published_at : post.created_at;
        if (!at || (state.period.start && at < state.period.start) || (state.period.end && at >= state.period.end)) {
          return false;
        }
      }
      if (state.target === AI_PRACTICE_TARGET && state.material) {
        if (state.material === "no-issues") {
          if (isGitHubIssue(post)) return false;
        } else if (post.content_kind !== state.material) return false;
      }

      if (
        state.topicId > 0 &&
        !(
          Array.isArray(post.topic_ids) &&
          post.topic_ids.some((topicId) => Number(topicId) === state.topicId)
        )
      ) {
        return false;
      }

      if (!search) {
        return true;
      }

      return [post.title, post.original_title].some((value) =>
        String(value || "").toLocaleLowerCase("ko-KR").includes(search)
      );
    })
    .sort(comparePosts);

  const sequentialMode = hasActivePostFilters();
  const totalPages = sequentialMode
    ? null
    : filtered.length === 0
      ? 0
      : Math.ceil(filtered.length / state.pageSize);
  const safePage = sequentialMode
    ? state.page
    : totalPages === 0
      ? 1
      : Math.min(state.page, totalPages);
  if (safePage !== state.page && !state.archive?.rank_jump_error) {
    state.page = safePage;
    syncStateToUrl();
  }

  const offset = (safePage - 1) * state.pageSize;
  const posts = filtered.slice(offset, offset + state.pageSize);

  return {
    posts,
    totalPosts: allPosts.length,
    filteredPosts: sequentialMode ? null : filtered.length,
    hasExactFilteredTotal: !sequentialMode,
    pagination: {
      mode: sequentialMode ? "sequential" : "numbered",
      page: safePage,
      page_size: state.pageSize,
      total_pages: totalPages,
      visible_from: posts.length ? offset + 1 : 0,
      visible_to: posts.length ? offset + posts.length : 0,
      has_previous: safePage > 1,
      has_next: sequentialMode
        ? offset + posts.length < filtered.length
        : totalPages > 0 && safePage < totalPages,
    },
  };
}

function renderSubjectOptions() {
  const rawOptions = Array.isArray(state.archive?.subject_options)
    ? state.archive.subject_options
    : Array.isArray(state.archive?.posts)
      ? state.archive.posts.map((post) => post.subject)
      : [];
  const options = [];
  const seen = new Set();

  for (const rawOption of state.target === AI_PRACTICE_TARGET ? AI_PRACTICE_SUBJECTS : rawOptions) {
    const value = normalizeSubject(rawOption);
    if (!value || seen.has(value)) {
      continue;
    }
    seen.add(value);
    options.push(value);
  }

  options.sort((left, right) => left.localeCompare(right, "ko-KR"));
  const allOption = document.createElement("option");
  allOption.value = "";
  allOption.textContent = isMixedArchive()
    ? "전체 말머리/주제"
    : isArticleArchive() && state.target !== AI_PRACTICE_TARGET
      ? "전체 주제"
      : "전체 말머리";
  const subjectOptions = options.slice(0, 100).map(createSubjectOption);

  const selected = state.filtersEdited ? elements.subjectSelect.value : state.subject;
  elements.subjectSelect.replaceChildren(allOption, ...subjectOptions);
  setSubjectControlValue(selected);
}

function createSubjectOption(value) {
  const option = document.createElement("option");
  option.value = value;
  option.textContent = value;
  return option;
}

function setSubjectControlValue(value) {
  const hasOption = Array.from(elements.subjectSelect.options).some(
    (option) => option.value === value
  );
  if (value && !hasOption) {
    elements.subjectSelect.append(createSubjectOption(value));
  }
  elements.subjectSelect.value = value;
}

function normalizePagination(rawPagination, filteredPosts, visibleCount) {
  const page = normalizePositiveNumber(rawPagination?.page, state.page);
  const pageSize = normalizePositiveNumber(rawPagination?.page_size, state.pageSize);
  const mode = rawPagination?.mode === "sequential" ? "sequential" : "numbered";
  const normalizedFilteredPosts = normalizeNonNegativeNumber(filteredPosts, visibleCount);
  const totalPages = mode === "sequential"
    ? null
    : normalizeNonNegativeNumber(
        rawPagination?.total_pages,
        normalizedFilteredPosts === 0
          ? 0
          : Math.ceil(normalizedFilteredPosts / pageSize)
      );
  const fallbackFrom = visibleCount ? (page - 1) * pageSize + 1 : 0;

  return {
    mode,
    page,
    page_size: pageSize,
    total_pages: totalPages,
    quick_page_count: rawPagination?.quick_page_count == null ? null
      : Math.min(QUICK_PAGE_COUNT, normalizeNonNegativeNumber(rawPagination.quick_page_count, 0)),
    visible_from: normalizeNonNegativeNumber(rawPagination?.visible_from, fallbackFrom),
    visible_to: normalizeNonNegativeNumber(
      rawPagination?.visible_to,
      visibleCount ? fallbackFrom + visibleCount - 1 : 0
    ),
    has_previous: Boolean(rawPagination?.has_previous ?? page > 1),
    has_next: Boolean(
      rawPagination?.has_next ?? (mode === "numbered" && totalPages > 0 && page < totalPages)
    ),
    previous_cursor: mode === "sequential"
      ? String(rawPagination?.previous_cursor || "")
      : "",
    next_cursor: mode === "sequential"
      ? String(rawPagination?.next_cursor || "")
      : "",
    ...(rawPagination?.rank_jump === true ? { rank_jump: true } : {}),
    ...(rawPagination?.bounded_scan ? {
      bounded_scan: true,
      last_page: normalizeNonNegativeNumber(rawPagination.last_page, 0),
      ...(rawPagination.scan_window ? { scan_window: rawPagination.scan_window } : {}),
    } : {}),
  };
}

function renderSummary(view) {
  const archive = getCurrentArchive();
  const sources = getCurrentSources();
  const source = sources[0] || state.archive?.source;
  const summary = state.archive?.summary || {};
  const siteUrl = ARCHIVE_SITE_LINKS[state.target];
  elements.archiveSiteLink.hidden = !siteUrl;
  if (siteUrl) {
    elements.archiveSiteLink.href = siteUrl;
    elements.archiveSiteLink.setAttribute("aria-label", `${ARCHIVE_TAB_LABELS[state.target]} 바로가기 (새 탭)`);
  } else {
    elements.archiveSiteLink.removeAttribute("href");
    elements.archiveSiteLink.removeAttribute("aria-label");
  }

  if (archive) {
    const descriptionLead =
      ARCHIVE_MASTHEAD_DESCRIPTIONS[archive.archive_key] || `${archive.description}.`;
    const selection = ARCHIVE_SELECTIONS[archive.archive_key];
    const collectionNotice = document.createElement("span");
    collectionNotice.textContent = selection?.description || LIST_ONLY_DESCRIPTION;
    if (selection) {
      const guideLink = document.createElement("a");
      guideLink.className = "selection-guide-link";
      guideLink.href = selection.url;
      guideLink.textContent = "선별 기준";
      collectionNotice.append(" ", guideLink);
    } else {
      collectionNotice.setAttribute("data-nosnippet", "");
    }
    elements.sourceDescription.replaceChildren(
      descriptionLead,
      document.createElement("br"),
      collectionNotice
    );
    elements.archiveTitle.textContent = ARCHIVE_HEADINGS[archive.archive_key] || `${archive.display_name} 아카이브`;
    elements.board.setAttribute("aria-label", `${archive.display_name} 저장 글`);
  } else if (source) {
    elements.sourceDescription.textContent = `${source.board_name}에서 ${SOURCE_DESCRIPTION}`;
    elements.archiveTitle.textContent = "선별 글 아카이브";
    elements.board.setAttribute("aria-label", "저장된 커뮤니티 글");
  } else {
    elements.sourceDescription.textContent = state.archive?.error || "대상 게시판 정보를 확인할 수 없습니다.";
    elements.archiveTitle.textContent = "선별 글 아카이브";
    elements.board.setAttribute("aria-label", "저장된 커뮤니티 글");
  }

  elements.summaryTotal.textContent = numberFormatter.format(view.totalPosts);
  if (elements.refreshList) {
    elements.refreshList.hidden = state.target === FAVORITES_TARGET || state.dataSource === "unavailable";
  }
  elements.summaryLatest.textContent = formatDateTime(
    summary.latest_seen_at || findLatestSeenAt(state.archive?.posts)
  );

  elements.runCount.hidden = !Array.isArray(state.archive?.runs);
  elements.runCount.textContent = numberFormatter.format(state.archive?.runs?.length ?? 0);
}

function renderTopicPanel() {
  const communityArchive = !isArticleArchive() && !isMixedArchive();
  elements.topicPanel.hidden = !communityArchive;
  if (!communityArchive) {
    elements.topicList.replaceChildren();
    return;
  }

  const trends = state.archive?.topic_trends;
  const topics = Array.isArray(trends?.topics) ? trends.topics : [];
  const selectedTopic = state.archive?.selected_topic;
  const selectedTopicId = normalizePositiveNumber(selectedTopic?.topic_id, 0);
  const selectedLabel = selectedTopicId === state.topicId
    ? String(selectedTopic?.label || "").trim()
    : "";

  elements.topicClear.hidden = state.topicId === 0;
  elements.topicClear.textContent = selectedLabel
    ? `‘${selectedLabel}’ 필터 해제`
    : "전체 글 보기";
  elements.topicList.replaceChildren();

  for (const topic of topics) {
    const topicId = normalizePositiveNumber(topic?.topic_id, 0);
    const label = String(topic?.label || "").trim();
    if (!topicId || !label) {
      continue;
    }
    const count = normalizeNonNegativeNumber(topic?.post_count, 0);
    const entry = document.createElement("article");
    entry.className = "topic-entry";

    const button = document.createElement("button");
    button.className = "topic-item";
    button.type = "button";
    button.dataset.topicId = String(topicId);
    button.setAttribute("aria-pressed", String(topicId === state.topicId));
    button.setAttribute(
      "aria-label",
      `${label}, ${numberFormatter.format(count)}개 글`
    );

    const labelElement = document.createElement("span");
    labelElement.className = "topic-label";
    labelElement.textContent = label;
    const countElement = document.createElement("span");
    countElement.className = "topic-count";
    countElement.textContent = `(${numberFormatter.format(count)}개)`;
    button.append(labelElement, countElement);
    button.addEventListener("click", () => {
      applyTopicFilter(topicId === state.topicId ? 0 : topicId);
    });
    entry.append(button);
    const representative = Array.isArray(topic.representative_posts)
      ? topic.representative_posts.find(post => String(post?.title || "").trim()
        && /^https?:\/\//i.test(String(post?.post_url || "").trim()) && getSafeHttpUrl(post.post_url)) : null;
    if (representative) {
      const source = document.createElement("a");
      source.className = "topic-source";
      source.href = getSafeHttpUrl(representative.post_url);
      const id = representative.post_id ?? state.archive?.posts?.find(post =>
        post.post_url === representative.post_url)?.post_id;
      if (Number.isSafeInteger(id) && id > 0) source.setAttribute("data-open-post", String(id));
      source.target = "_blank";
      source.rel = "noopener noreferrer";
      source.title = String(representative.title);
      source.textContent = `대표 글: ${representative.title}`;
      entry.append(source);
    }
    elements.topicList.append(entry);
  }

  const hasTopics = elements.topicList.childElementCount > 0;
  elements.topicEmpty.hidden = hasTopics;
  elements.topicEmpty.textContent = hasTopics ? "" : trends
    ? "반복해서 다뤄진 토픽이 아직 없습니다."
    : state.dataSource === "fallback"
      ? "로컬 스냅샷에는 토픽 정보가 없습니다."
      : "첫 토픽 분석이 완료되면 여기에 표시됩니다.";

  if (trends) {
    const windowHours = normalizeNonNegativeNumber(trends.window_hours, 0);
    elements.topicPanelMeta.textContent =
      `${numberFormatter.format(windowHours)}시간 기준 · ` +
      `${formatDateTime(trends.generated_at)} 갱신`;
    elements.topicPanelScope.textContent =
      `해당 기간 수집 글 ${numberFormatter.format(normalizeNonNegativeNumber(trends.eligible_post_count, 0))}개 중 ` +
      `${numberFormatter.format(normalizeNonNegativeNumber(trends.analyzed_post_count, 0))}개의 제목·말머리를 분석했습니다. 전체 게시판의 통계는 아닙니다.`;
  } else {
    elements.topicPanelMeta.textContent = "제목·말머리 기준";
    elements.topicPanelScope.textContent = "수집한 글의 제목·말머리에서 반복되는 주제를 묶습니다. 전체 게시판의 통계는 아닙니다.";
  }

  if (state.topicId > 0 && isCompactTopicPanel()) {
    setTopicPanelExpanded(true);
  }
  restoreTopicFocus();
}

function applyTopicFilter(topicId) {
  const normalized = normalizePositiveNumber(topicId, 0);
  if (normalized === state.topicId) {
    return;
  }
  cancelFilterUpdate();
  state.topicId = normalized;
  state.page = 1;
  state.cursor = "";
  state.focusPageContentAfterLoad = false;
  state.focusTopicAfterLoad = true;
  syncStateToUrl({ replace: false });
  loadArchive();
}

function restoreTopicFocus() {
  if (!state.focusTopicAfterLoad) {
    return;
  }
  state.focusTopicAfterLoad = false;
  window.requestAnimationFrame(() => {
    const selectedButton = state.topicId > 0
      ? elements.topicList.querySelector(`[data-topic-id="${state.topicId}"]`)
      : null;
    const target = selectedButton ||
      (state.topicId > 0 && !elements.topicClear.hidden
        ? elements.topicClear
        : elements.topicPanelTitle);
    target?.focus({ preventScroll: true });
  });
}

function isCompactTopicPanel() {
  return typeof window.matchMedia === "function"
    ? window.matchMedia(COMPACT_TOPIC_PANEL_QUERY).matches
    : false;
}

function setTopicPanelExpanded(expanded) {
  state.topicPanelExpanded = Boolean(expanded);
  elements.topicPanelToggle.setAttribute(
    "aria-expanded",
    String(state.topicPanelExpanded)
  );
  elements.topicPanelToggleState.textContent = state.topicPanelExpanded
    ? "접기"
    : "펼치기";
  elements.topicPanelContent.hidden = !state.topicPanelExpanded;
}

function syncTopicPanelForViewport() {
  if (!isCompactTopicPanel()) {
    setTopicPanelExpanded(true);
    return;
  }
  setTopicPanelExpanded(state.topicId > 0);
}

function renderNotice() {
  if (state.dataSource === "refreshing" || state.dataSource === "stale") {
    elements.dataNotice.textContent = state.dataSource === "refreshing"
      ? "최신 목록을 확인하는 중입니다. 먼저 불러온 목록을 표시합니다."
      : "목록을 갱신하지 못해 먼저 불러온 목록을 표시합니다. 최신 상태와 다를 수 있습니다.";
    elements.dataNotice.hidden = false;
    if (state.dataSource === "stale") {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "button button-secondary";
      retry.textContent = "다시 시도";
      retry.addEventListener("click", () => loadArchive());
      elements.dataNotice.append(" ", retry);
    }
    return;
  }

  if (state.dataSource === "fallback") {
    elements.dataNotice.textContent =
      "라이브 데이터 연결에 실패해 로컬 스냅샷을 표시합니다. 최신 상태와 다를 수 있습니다.";
    elements.dataNotice.hidden = false;
    return;
  }

  if (state.dataSource === "unavailable") {
    elements.dataNotice.textContent = state.archive?.error || "데이터를 불러오지 못했습니다.";
    elements.dataNotice.hidden = false;
    return;
  }

  elements.dataNotice.hidden = true;
  elements.dataNotice.textContent = "";
}

function renderRuns(runs) {
  elements.runs.replaceChildren();

  if (runs.length === 0) {
    const empty = document.createElement("p");
    empty.className = "drawer-empty";
    empty.textContent = "표시할 수집 실행 기록이 없습니다.";
    elements.runs.append(empty);
    return;
  }

  for (const run of runs) {
    const item = document.createElement("article");
    item.className = "run-item";

    const heading = document.createElement("div");
    heading.className = "run-heading";

    const status = document.createElement("strong");
    const statusInfo = getRunStatus(run.status);
    status.className = `run-status ${statusInfo.className}`;
    status.textContent = statusInfo.label;

    const type = document.createElement("span");
    const runType = getRunTypeLabel(run.run_type);
    type.textContent = run.board_name ? `${run.board_name} · ${runType}` : runType;

    const started = document.createElement("time");
    started.dateTime = String(run.started_at || "");
    started.textContent = formatDateTime(run.started_at);

    heading.append(status, type, started);
    item.append(heading);

    const metrics = document.createElement("dl");
    metrics.className = "run-metrics";
    metrics.append(
      createMetric("페이지", run.scanned_pages),
      createMetric("확인", run.scanned_posts),
      createMetric("저장", run.matched_posts)
    );
    item.append(metrics);

    if (run.error_message) {
      const error = document.createElement("p");
      error.className = "run-error";
      error.textContent = String(run.error_message);
      item.append(error);
    }

    elements.runs.append(item);
  }
}

function createMetric(label, value) {
  const wrapper = document.createElement("div");
  const term = document.createElement("dt");
  const description = document.createElement("dd");
  term.textContent = label;
  description.textContent = numberFormatter.format(normalizeNonNegativeNumber(value, 0));
  wrapper.append(term, description);
  return wrapper;
}

function renderPosts(posts) {
  elements.posts.replaceChildren();

  if (state.dataSource === "unavailable") {
    reserveBoardRows(3);
    if (state.archive?.rank_jump_error) {
      renderBoardState(state.archive.error, "처음 페이지", () => goToPage(1));
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "button button-secondary";
      retry.textContent = "다시 시도";
      retry.addEventListener("click", () => loadArchive());
      elements.posts.querySelector(".board-state-content").append(retry);
      return;
    }
    renderBoardState(state.archive?.error || "목록을 불러오지 못했습니다.",
      state.archive?.input_error ? "필터 초기화" : "다시 시도",
      state.archive?.input_error ? resetFilters : loadArchive);
    return;
  }

  if (posts.length === 0) {
    reserveBoardRows(3);
    const pagination = state.archive?.pagination;
    if (state.target === FAVORITES_TARGET && !pagination?.has_next && !pagination?.has_previous) {
      renderBoardState("아직 즐겨찾기한 글이 없습니다. 글 오른쪽 끝의 ☆을 눌러 함께 모아보세요.");
      return;
    }
    if (pagination?.bounded_scan && pagination.has_next && pagination.next_cursor) {
      renderBoardState("이 구간에는 조건에 맞는 글이 없습니다.", "다음 구간",
        () => goToCursor(pagination.next_cursor, pagination.page + 1));
    } else {
      renderBoardState(pagination?.bounded_scan && pagination.has_previous
        ? "이 구간에는 조건에 맞는 글이 없습니다." : "현재 조건에 맞는 글이 없습니다.",
      "필터 초기화", resetFilters);
    }
    return;
  }

  reserveBoardRows(posts.length);

  let summaryIndex = 0;
  const today = koreanArchiveDate(Date.now());
  for (const post of posts) {
    const row = document.createElement("article");
    row.className = "board-row post-row";
    row.setAttribute("role", "row");

    const numberCell = createCell(
      post.external_post_id || "-",
      "cell-number numeric-cell"
    );
    const sourceCell = createSourceCell(post);
    const subjectCell = createSubjectCell(post);
    const hasSummary = isAiPracticePost(post) || (isGameNewsPost(post) && String(post.summary || "").trim());
    const summaryId = hasSummary ? `ai-summary-${++summaryIndex}` : "";
    const titleCell = createTitleCell(post, summaryId);
    const upvotesCell = createCell(
      isMixedArchive() && isArticlePost(post)
        ? "-"
        : numberFormatter.format(normalizeSignedInteger(post.upvotes, 0)),
      "cell-upvotes numeric-cell"
    );
    const dateCell = createCell(
      isArticlePost(post) ? articlePublicationDate(post) : formatPostDate(post.created_at),
      "cell-date numeric-cell"
    );
    const stamp = !isArticlePost(post) && communityPostTime(post, today);
    if (stamp) {
      const time = document.createElement("time");
      time.className = "post-clock";
      time.dateTime = stamp.iso;
      time.setAttribute("aria-label", stamp.label);
      time.textContent = stamp.compact;
      upvotesCell.append(time);
      dateCell.title = stamp.label;
    }
    const feedbackCell = createFeedbackCell(post);
    row.append(
      ...(isMixedArchive()
        ? [
            numberCell,
            sourceCell,
            subjectCell,
            titleCell,
            upvotesCell,
            dateCell,
            feedbackCell,
          ]
        : [
            numberCell,
            subjectCell,
            sourceCell,
            titleCell,
            upvotesCell,
            dateCell,
            feedbackCell,
          ])
    );

    row.append(createFavoriteCell(post));
    elements.posts.append(row);
    if (summaryId) elements.posts.append(createAiPracticeSummary(post, summaryId));
  }
}

function createCell(value, className) {
  const cell = document.createElement("span");
  cell.className = `board-cell ${className}`;
  cell.setAttribute("role", "cell");
  cell.textContent = String(value);
  return cell;
}

function createSubjectCell(post) {
  const value = String(post?.subject || "").trim();
  const cell = createCell("", "cell-subject");

  if (isMixedArchive() && isGameNewsPost(post)) {
    const sources = getCurrentSources();
    const sourceLabel = getArticleSourceLabel(post, sources) || "-";
    const subjectLabel = getArticleSubjectLabel(value) || "-";
    cell.textContent = `${sourceLabel}-${subjectLabel}`;
    cell.setAttribute(
      "aria-label",
      `출처 ${getArticleSourceFullName(post, sources) || sourceLabel}, 주제 ${value || "없음"}`
    );
    return cell;
  }

  if (!value) {
    return cell;
  }

  if (isAiPracticePost(post)) {
    const desktopContent = document.createElement("span");
    const mobileContent = document.createElement("span");
    desktopContent.className = "subject-preview-desktop";
    mobileContent.className = "subject-preview-mobile";
    desktopContent.textContent = value;
    mobileContent.textContent = AI_PRACTICE_MOBILE_SUBJECTS[value] || value;
    cell.setAttribute("aria-label", value);
    cell.append(desktopContent, mobileContent);
    return cell;
  }

  if (isArticleArchive()) {
    const label = getArticleSubjectLabel(value);
    cell.textContent = label;
    if (label !== value) {
      cell.setAttribute("aria-label", `주제 ${value}`);
    }
    return cell;
  }

  const desktopPreview = createSubjectPreview(value, DESKTOP_SUBJECT_PREVIEW_LENGTH);
  const mobilePreview = createSubjectPreview(value, MOBILE_SUBJECT_PREVIEW_LENGTH);
  const desktopContent = document.createElement("span");
  const mobileContent = document.createElement("span");
  desktopContent.className = "subject-preview-desktop";
  mobileContent.className = "subject-preview-mobile";
  desktopContent.textContent = desktopPreview;
  mobileContent.textContent = mobilePreview;
  cell.append(desktopContent, mobileContent);

  if (desktopPreview !== value || mobilePreview !== value) {
    cell.setAttribute("aria-label", value);
  }

  return cell;
}

function createFeedbackCell(post) {
  const cell = document.createElement("span");
  cell.className = "board-cell cell-feedback";
  cell.setAttribute("role", "cell");

  if (state.target !== "game-news" || !isGameNewsPost(post) || !state.feedbackSession?.capabilities?.rate) {
    return cell;
  }

  const postKey = normalizeFeedbackKey(post?.feedback_key);
  if (!postKey) {
    const unavailable = document.createElement("span");
    unavailable.className = "visually-hidden";
    unavailable.textContent = "이 글은 아직 평가할 수 없습니다.";
    cell.append(unavailable);
    return cell;
  }

  const button = document.createElement("button");
  button.className = "feedback-open-button";
  button.type = "button";
  button.dataset.postKey = postKey;
  button.textContent = "평가";
  button.addEventListener("click", () => openFeedbackDialog(post, button));
  cell.append(button);
  syncFeedbackOpenButton(button);
  return cell;
}

function openFeedbackDialog(post, trigger) {
  const postKey = normalizeFeedbackKey(post?.feedback_key);
  if (!postKey || typeof elements.feedbackDialog.showModal !== "function") {
    return;
  }
  const title = String(post?.title || "게임 기사");
  state.feedbackDialogPost = post;
  state.feedbackDialogTrigger = trigger;
  elements.feedbackArticleTitle.textContent = title;
  elements.feedbackDialogToolbar.dataset.postKey = postKey;
  elements.feedbackDialogToolbar.setAttribute("aria-label", `「${title}」 평가`);
  elements.feedbackDialogToolbar.replaceChildren();

  for (const rating of FEEDBACK_RATINGS) {
    const button = document.createElement("button");
    button.className = "feedback-button";
    button.type = "button";
    button.dataset.rating = String(rating.level);
    button.dataset.feedbackLabel = rating.label;
    button.setAttribute("aria-label", rating.label);
    button.setAttribute("aria-pressed", "false");
    button.textContent = rating.icon;
    button.addEventListener("click", () => {
      void submitRating(postKey, rating.level, elements.feedbackDialogToolbar, button);
    });
    elements.feedbackDialogToolbar.append(button);
  }

  const hideButton = document.createElement("button");
  hideButton.className = "feedback-button feedback-hide";
  hideButton.type = "button";
  hideButton.dataset.action = "hide";
  hideButton.setAttribute("aria-label", "목록에서 숨기고 강한 비선호로 기록");
  hideButton.textContent = "×";
  hideButton.addEventListener("click", () => {
    void hidePost(post, elements.feedbackDialogToolbar, hideButton);
  });
  elements.feedbackDialogToolbar.append(hideButton);

  elements.feedbackDialog.showModal();
  syncFeedbackToolbar(elements.feedbackDialogToolbar);
  window.requestAnimationFrame(() => {
    const selected = elements.feedbackDialogToolbar.querySelector(
      '.feedback-button[aria-pressed="true"]'
    );
    (selected || elements.feedbackDialogToolbar.querySelector("button"))?.focus();
  });
}

function normalizeFeedbackKey(value) {
  const key = String(value || "").trim().toLocaleLowerCase("en-US");
  return FEEDBACK_KEY_PATTERN.test(key) ? key : "";
}

async function loadFeedbackState(posts) {
  const session = await ensureFeedbackSession();
  if (!session?.capabilities?.rate) {
    state.feedbackByPost.clear();
    state.feedbackReady = false;
    syncRenderedFeedbackControls();
    return;
  }
  const postKeys = [...new Set(
    posts.map((post) => normalizeFeedbackKey(post?.feedback_key)).filter(Boolean)
  )];
  if (!postKeys.length) {
    state.feedbackReady = true;
    syncRenderedFeedbackControls();
    return;
  }

  try {
    const params = new URLSearchParams();
    for (const postKey of postKeys) {
      params.append("post_key", postKey);
    }
    const payload = await fetchGameNewsJson(`/api/game-news/feedback?${params}`);
    for (const item of Array.isArray(payload?.items) ? payload.items : []) {
      const postKey = normalizeFeedbackKey(item?.post_key);
      if (postKey) {
        state.feedbackByPost.set(postKey, normalizeFeedbackState(item));
      }
    }
    state.feedbackReady = true;
    syncRenderedFeedbackControls();
    void refreshHiddenCount();
  } catch (error) {
    state.feedbackReady = false;
    syncRenderedFeedbackControls();
    showFeedbackToast(`평가 기록을 불러오지 못했습니다: ${error.message}`);
  }
}

async function ensureFeedbackSession() {
  if (state.feedbackSession) {
    return state.feedbackSession;
  }
  if (!state.feedbackSessionPromise) {
    state.feedbackSessionPromise = fetchGameNewsJson("/api/game-news/session", {
      headers: { "X-TodayCommunity-Archive-Filters": "1" },
    })
      .then(({ excluded_archive_keys: keys, ...session }) => {
        if (session.authentication === "authenticated" && Array.isArray(keys)) {
          applyArchiveFilterPreference(keys);
        }
        state.feedbackSession = session;
        return session;
      })
      .finally(() => {
        state.feedbackSessionPromise = null;
      });
  }
  return state.feedbackSessionPromise;
}

const GUEST_AD_ENABLED = false;
let guestBannerAttempted = false;

function initializeGuestBanner(session) {
  // A UI fallback to guest is not proof of a successful server session check.
  const isVerifiedGuest = () => session === state.feedbackSession
    && session?.authentication === "guest" && session.actor === null
    && session.capabilities?.rate === false && session.capabilities?.manage_auth === false;
  if (!GUEST_AD_ENABLED || guestBannerAttempted || !isVerifiedGuest()
    || window.location.origin !== ORIGIN
    || !window.matchMedia("(min-width: 320px)").matches) {
    return;
  }
  const slot = document.querySelector("#guest-ad");
  const mount = document.querySelector("#guest-ad-content");
  if (!slot || !mount || document.querySelector("#aclib")) {
    return;
  }
  const desktopBanner = window.matchMedia("(min-width: 820px)").matches;
  const zoneId = desktopBanner ? "12331002" : "12327306";
  const minimumViewport = desktopBanner ? "(min-width: 820px)" : "(min-width: 320px)";
  slot.dataset.format = desktopBanner ? "leaderboard" : "mobile";
  // One library and one banner per document, including tab/filter/page changes.
  // Resizing only hides a placement that no longer fits; it never requests another zone.
  guestBannerAttempted = true;
  const library = document.createElement("script");
  library.id = "aclib";
  library.async = true;
  library.src = "https://acscdn.com/script/aclib.js";
  library.onerror = () => {
    slot.hidden = true;
    mount.replaceChildren();
  };
  library.onload = () => {
    if (!isVerifiedGuest() || !window.matchMedia(minimumViewport).matches
      || typeof window.aclib?.runBanner !== "function") {
      library.onerror();
      return;
    }
    // Adcash locates the placement through the calling script's parent element.
    const tag = document.createElement("script");
    tag.textContent = `try {
      aclib.runBanner({ zoneId: '${zoneId}' });
    } catch {
      document.getElementById('guest-ad').hidden = true;
    }`;
    mount.append(tag);
  };
  slot.hidden = false;
  document.head.append(library);
}

function normalizeFeedbackState(item) {
  const rating = Number(item?.rating_level);
  return {
    post_key: normalizeFeedbackKey(item?.post_key),
    rating_level: FEEDBACK_RATINGS.some((entry) => entry.level === rating)
      ? rating
      : null,
    feedback_version: normalizeNonNegativeNumber(item?.feedback_version, 0),
    reason_code: item?.reason_code ? String(item.reason_code) : null,
    hidden: Boolean(item?.hidden),
  };
}

function syncRenderedFeedbackControls() {
  for (const button of elements.posts.querySelectorAll(".feedback-open-button")) {
    syncFeedbackOpenButton(button);
  }
  if (elements.feedbackDialog.open) {
    syncFeedbackToolbar(elements.feedbackDialogToolbar);
  }
}

function syncFeedbackOpenButton(button) {
  const postKey = normalizeFeedbackKey(button?.dataset?.postKey);
  const feedback = state.feedbackByPost.get(postKey) || { rating_level: null };
  const rating = FEEDBACK_RATINGS.find((entry) => entry.level === feedback.rating_level);
  const pending = state.pendingFeedback.has(postKey);
  button.classList.toggle("is-rated", Boolean(rating));
  button.disabled = !state.feedbackReady || pending;
  button.setAttribute(
    "aria-label",
    rating ? `평가 열기, 현재 ${rating.label}` : "평가 열기"
  );
  button.title = button.disabled && !pending
    ? "평가 기록을 확인한 뒤 사용할 수 있습니다."
    : button.getAttribute("aria-label");
}

function syncFeedbackToolbar(toolbar) {
  const postKey = normalizeFeedbackKey(toolbar?.dataset?.postKey);
  const feedback = state.feedbackByPost.get(postKey) || { rating_level: null };
  const pending = state.pendingFeedback.has(postKey);
  const disabled = !state.feedbackReady || pending;
  const buttons = Array.from(toolbar.querySelectorAll("button"));
  let rovingIndex = 0;

  for (const [index, button] of buttons.entries()) {
    const rating = Number(button.dataset.rating);
    const selected = Number.isInteger(rating) && rating === feedback.rating_level;
    if (button.hasAttribute("aria-pressed")) {
      button.setAttribute("aria-pressed", String(selected));
      const label = button.dataset.feedbackLabel || "평가";
      button.setAttribute(
        "aria-label",
        selected ? `${label}, 선택됨, 다시 누르면 평가 지우기` : label
      );
    }
    if (selected) {
      rovingIndex = index;
    }
    button.disabled = disabled;
    button.title = disabled && !pending
      ? "평가 기록을 확인한 뒤 사용할 수 있습니다."
      : button.getAttribute("aria-label");
  }
  buttons.forEach((button, index) => {
    button.tabIndex = index === rovingIndex ? 0 : -1;
  });
  toolbar.setAttribute("aria-busy", String(pending));
}

function handleFeedbackToolbarKeydown(event) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
    return;
  }
  const buttons = Array.from(event.currentTarget.querySelectorAll("button:not(:disabled)"));
  if (!buttons.length) {
    return;
  }
  event.preventDefault();
  const currentIndex = Math.max(0, buttons.indexOf(document.activeElement));
  let nextIndex = currentIndex;
  if (event.key === "Home") {
    nextIndex = 0;
  } else if (event.key === "End") {
    nextIndex = buttons.length - 1;
  } else {
    const offset = event.key === "ArrowRight" ? 1 : -1;
    nextIndex = (currentIndex + offset + buttons.length) % buttons.length;
  }
  buttons.forEach((button, index) => {
    button.tabIndex = index === nextIndex ? 0 : -1;
  });
  buttons[nextIndex].focus();
}

async function submitRating(postKey, ratingLevel, toolbar, sourceButton) {
  if (state.pendingFeedback.has(postKey)) {
    return;
  }
  const current = state.feedbackByPost.get(postKey)?.rating_level ?? null;
  const nextRating = current === ratingLevel ? null : ratingLevel;
  state.pendingFeedback.add(postKey);
  syncFeedbackToolbar(toolbar);
  let saved = false;
  try {
    const payload = await postGameNewsJson("/api/game-news/feedback", {
      post_key: postKey,
      rating_level: nextRating,
      reason_code: null,
      idempotency_key: createRequestKey("feedback"),
    });
    state.feedbackByPost.set(postKey, normalizeFeedbackState(payload.item));
    const label = nextRating === null
      ? "평가를 지웠습니다."
      : `${FEEDBACK_RATINGS.find((item) => item.level === nextRating)?.label || "평가"}으로 기록했습니다.`;
    showFeedbackToast(label);
    saved = true;
  } catch (error) {
    showFeedbackToast(`평가를 저장하지 못했습니다: ${error.message}`);
  } finally {
    state.pendingFeedback.delete(postKey);
    syncRenderedFeedbackControls();
    if (saved && elements.feedbackDialog.open) {
      elements.feedbackDialog.close();
    } else if (sourceButton.isConnected) {
      sourceButton.focus({ preventScroll: true });
    }
  }
}

async function hidePost(post, toolbar, sourceButton) {
  const postKey = normalizeFeedbackKey(post?.feedback_key);
  if (!postKey || state.pendingFeedback.has(postKey)) {
    return;
  }
  state.pendingFeedback.add(postKey);
  syncFeedbackToolbar(toolbar);
  try {
    await postGameNewsJson("/api/game-news/visibility", {
      post_key: postKey,
      action: "hide",
      idempotency_key: createRequestKey("hide"),
    });
    invalidateHiddenCount();
    const title = String(post?.title || "게임 기사");
    const triggerButtons = Array.from(
      elements.posts.querySelectorAll(".feedback-open-button")
    );
    const triggerIndex = Math.max(0, triggerButtons.indexOf(state.feedbackDialogTrigger));
    state.feedbackDialogTrigger = null;
    if (elements.feedbackDialog.open) {
      elements.feedbackDialog.close();
    }
    state.archive.posts = (state.archive.posts || []).filter(
      (item) => normalizeFeedbackKey(item?.feedback_key) !== postKey
    );
    renderPosts(getViewModel().posts);
    window.requestAnimationFrame(() => {
      const remaining = Array.from(
        elements.posts.querySelectorAll(".feedback-open-button:not(:disabled)")
      );
      remaining[Math.min(triggerIndex, Math.max(0, remaining.length - 1))]
        ?.focus({ preventScroll: true });
    });
    showFeedbackToast(`「${title}」을 숨겼습니다.`, async () => {
      await restoreHiddenPost(postKey);
    });
    void refreshHiddenCount();
    markArchiveChanged();
    void loadArchive();
  } catch (error) {
    showFeedbackToast(`글을 숨기지 못했습니다: ${error.message}`);
    if (sourceButton.isConnected) {
      sourceButton.focus({ preventScroll: true });
    }
  } finally {
    state.pendingFeedback.delete(postKey);
    syncRenderedFeedbackControls();
  }
}

async function restoreHiddenPost(postKey) {
  await postGameNewsJson("/api/game-news/visibility", {
    post_key: postKey,
    action: "restore",
    idempotency_key: createRequestKey("restore"),
  });
  invalidateHiddenCount();
  showFeedbackToast("숨긴 글을 목록에 복구했습니다.");
  markArchiveChanged();
  await loadArchive();
  void refreshHiddenCount();
}

async function fetchGameNewsJson(url, options = {}) {
  const { headers = {}, ...requestOptions } = options;
  const response = await fetch(url, {
    cache: "no-store",
    ...requestOptions,
    headers: { accept: "application/json", ...headers },
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const error = new Error(payload?.error || `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function postGameNewsJson(url, body) {
  return fetchGameNewsJson(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-TodayCommunity-Write": "1",
    },
    body: JSON.stringify(body),
  });
}

function postAuthJson(url, body) {
  return fetchGameNewsJson(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-TodayCommunity-Auth": "1",
    },
    body: JSON.stringify(body),
  });
}

function createRequestKey(prefix) {
  const random = globalThis.crypto?.randomUUID?.()
    || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
  return `${prefix}:${random}`;
}

function showFeedbackToast(message, undoAction = null) {
  window.clearTimeout(state.toastTimer);
  state.undoAction = undoAction;
  elements.feedbackToastMessage.textContent = String(message);
  elements.feedbackUndo.hidden = typeof undoAction !== "function";
  elements.feedbackToast.hidden = false;
  state.toastTimer = window.setTimeout(() => {
    state.undoAction = null;
    elements.feedbackToast.hidden = true;
  }, undoAction ? 10000 : 5000);
}

function createSourceCell(post) {
  const sources = getCurrentSources();
  if (isMixedArchive()) {
    const archive = findArchive(getAvailableArchives(), post?.archive_key);
    const label = ARCHIVE_ROW_LABELS[post?.archive_key]
      || String(archive?.display_name || post?.archive_key || "-");
    const cell = createCell(label, "cell-source");
    const fullName = String(archive?.display_name || "").trim();
    if (fullName && fullName !== label) {
      cell.setAttribute("aria-label", `소속 ${fullName}`);
    }
    return cell;
  }

  const label = getArticleSourceLabel(post, sources);
  const cell = createCell(label || "-", "cell-source");
  const fullName = getArticleSourceFullName(post, sources);

  if (fullName && fullName.toLocaleLowerCase("ko-KR") !== label) {
    cell.setAttribute("aria-label", `출처 ${fullName}`);
  }

  return cell;
}

function getArticleSourceFullName(post, sources = []) {
  const source = Array.isArray(sources)
    ? sources.find((candidate) => candidate?.source_key === post?.source_key)
    : null;
  return String(post?.publisher || source?.board_name || source?.site_name || "").trim();
}

function getArticleSourceLabel(post, sources = []) {
  if (isAiPracticePost(post)) return getArticleSourceFullName(post, sources) || "출처 미상";
  const source = Array.isArray(sources)
    ? sources.find((candidate) => candidate?.source_key === post?.source_key)
    : null;
  const siteName = normalizeSiteIdentifier(source?.site_name);

  if (siteName) {
    return (ARTICLE_SOURCE_LABELS[siteName] || siteName).slice(0, 3);
  }

  const sourceKey = String(post?.source_key || "").trim();
  return normalizeSiteIdentifier(sourceKey.replace(/^game-news-/i, "")).slice(0, 3);
}

function getArticleSubjectLabel(subject) {
  const value = String(subject || "").trim();
  return ARTICLE_SUBJECT_LABELS[value.toLocaleLowerCase("en-US")] || value;
}

function normalizeSiteIdentifier(value) {
  const normalized = String(value || "")
    .trim()
    .toLocaleLowerCase("en-US")
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "");
  return normalized.split(/[./]/u, 1)[0].replace(/[^a-z0-9-]/gu, "");
}

function createSubjectPreview(value, previewLength) {
  const characters = subjectSegmenter
    ? Array.from(subjectSegmenter.segment(value), ({ segment }) => segment)
    : splitSubjectGraphemes(value);
  const preview = [];
  let visibleLength = 0;

  for (const character of characters) {
    if (/\s/u.test(character)) {
      if (preview.length && visibleLength < previewLength) {
        preview.push(character);
      }
      continue;
    }
    if (visibleLength >= previewLength) {
      break;
    }
    preview.push(character);
    visibleLength += 1;
  }

  return preview.join("").trimEnd();
}

function splitSubjectGraphemes(value) {
  const graphemes = [];
  let joinNext = false;

  for (const character of Array.from(value)) {
    const previous = graphemes[graphemes.length - 1];
    if (!previous) {
      graphemes.push(character);
      joinNext = character === "\u200d";
      continue;
    }

    if (joinNext || isGraphemeExtension(character)) {
      graphemes[graphemes.length - 1] += character;
      joinNext = character === "\u200d";
      continue;
    }

    if (isRegionalIndicator(character) && isUnpairedRegionalIndicator(previous)) {
      graphemes[graphemes.length - 1] += character;
      continue;
    }

    graphemes.push(character);
    joinNext = character === "\u200d";
  }

  return graphemes;
}

function isGraphemeExtension(character) {
  const codePoint = character.codePointAt(0);
  return (
    character === "\u200d" ||
    /\p{Mark}/u.test(character) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0x1f3fb && codePoint <= 0x1f3ff) ||
    (codePoint >= 0xe0020 && codePoint <= 0xe007f) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  );
}

function isRegionalIndicator(character) {
  const codePoint = character.codePointAt(0);
  return codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff;
}

function isUnpairedRegionalIndicator(grapheme) {
  const characters = Array.from(grapheme);
  return characters.length % 2 === 1 && characters.every(isRegionalIndicator);
}

function createTitleCell(post, summaryId = "") {
  const cell = document.createElement("span");
  cell.className = "board-cell cell-title";
  cell.setAttribute("role", "cell");

  const title = String(post.title || "제목 없음");
  const comments = normalizeNonNegativeNumber(post.comments, 0);
  const articleMode = isArticleArchive() || (isMixedArchive() && isArticlePost(post));
  const safeUrl = getSafeHttpUrl(post.post_url);
  const content = safeUrl
    ? document.createElement("a")
    : document.createElement("span");
  content.className = "post-title-content";

  if (safeUrl) {
    content.href = safeUrl;
    content.target = "_blank";
    content.rel = "noreferrer noopener";
    content.title = title;
    content.setAttribute(
      "aria-label",
      articleMode ? `${title}, 원문 열기` : `${title}, 댓글 ${comments}개, 원문 열기`
    );
    if (reading && Number.isSafeInteger(post.post_id) && post.post_id > 0) {
      content.dataset.openPost = String(post.post_id);
      showReadingStatus(content, reading.status(state.target, post));
    }
  }

  const titleText = document.createElement("span");
  titleText.className = "post-title-text";
  titleText.textContent = title;
  const commentCount = document.createElement("span");
  commentCount.className = "post-comment-count";
  commentCount.setAttribute("aria-hidden", "true");
  commentCount.textContent = `[${numberFormatter.format(comments)}]`;
  content.append(titleText);
  if (!articleMode) {
    content.append(commentCount);
  }

  if (!safeUrl && !articleMode) {
    const commentDescription = document.createElement("span");
    commentDescription.className = "visually-hidden";
    commentDescription.textContent = `댓글 ${comments}개`;
    content.append(commentDescription);
  }

  cell.append(content);
  if (summaryId) {
    cell.classList.add("cell-title-with-summary");
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.id = `${summaryId}-toggle`;
    toggle.className = "ai-summary-toggle";
    const label = document.createElement("span");
    label.className = "ai-summary-label";
    label.textContent = "요약";
    toggle.append(label);
    toggle.setAttribute("aria-label", `${title}, 요약과 원문 정보`);
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-controls", summaryId);
    toggle.addEventListener("click", () => {
      const panel = document.getElementById(summaryId);
      if (!panel) return;
      const expanded = toggle.getAttribute("aria-expanded") !== "true";
      toggle.setAttribute("aria-expanded", String(expanded));
      panel.hidden = !expanded;
    });
    cell.append(toggle);
  }
  return cell;
}

const postDateFormatter = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Seoul", year: "2-digit", month: "2-digit", day: "2-digit",
});

function articlePublicationDate(post) {
  if (post.created_at_basis !== "source" || !post.created_at || !Number.isFinite(Date.parse(post.created_at))) return "-";
  if (post.created_at_precision === "date") {
    const rawDate = /^\d{4}-\d{2}-\d{2}/.exec(String(post.created_at_raw || ""))
      || /^\d{4}-\d{2}-\d{2}/.exec(String(post.created_at));
    if (rawDate) return rawDate[0].slice(2).replaceAll("-", ".");
  }
  return formatPostDate(post.created_at);
}

function isGitHubIssue(post) {
  return /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+/u.test(String(post?.post_url || ""));
}

function createAiPracticeSummary(post, summaryId) {
  const row = document.createElement("div");
  row.id = summaryId;
  row.className = "ai-summary-row";
  row.setAttribute("role", "row");
  row.hidden = true;
  const cell = document.createElement("div");
  cell.className = "ai-summary-content";
  cell.setAttribute("role", "cell");
  cell.setAttribute("aria-labelledby", `${summaryId}-toggle`);
  const summary = document.createElement("p");
  summary.className = "ai-summary-text";
  summary.textContent = String(post.summary || "").replace(/\s+/g, " ").trim();
  cell.append(summary);
  const fields = document.createElement("dl");
  fields.className = "ai-summary-metadata";
  if (isAiPracticePost(post) && post.original_title) {
    const term = document.createElement("dt");
    const description = document.createElement("dd");
    term.textContent = post.evidence_level === "introduction" ? "소개 원제" : "원제";
    description.textContent = post.original_title;
    fields.append(term, description);
    cell.append(fields);
  }
  const safeUrl = getSafeHttpUrl(post.post_url);
  if (safeUrl) {
    const link = document.createElement("a");
    link.href = safeUrl;
    link.target = "_blank";
    link.rel = "noreferrer noopener";
    link.textContent = "원문 읽기 ↗";
    if (Number.isSafeInteger(post.post_id) && post.post_id > 0) link.dataset.openPost = String(post.post_id);
    cell.append(link);
  }
  const published = document.createElement("span");
  published.className = "article-summary-date";
  published.textContent = `발행일 ${articlePublicationDate(post)}`;
  cell.append(published);
  row.append(cell);
  return row;
}

function createFavoriteCell(post) {
  const cell = createCell("", "cell-favorite");
  if (hasSecretLinkSession() && Number.isSafeInteger(post.post_id) && post.post_id > 0) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "favorite-button";
    button.dataset.postId = String(post.post_id);
    button.dataset.postTitle = String(post.title || "제목 없음");
    button.addEventListener("click", () => { void toggleFavorite(post, button); });
    syncFavoriteButton(button);
    cell.append(button);
  }
  return cell;
}

function syncFavoriteButton(button) {
  const id = Number(button.dataset.postId);
  const saved = state.favorites.get(id);
  button.disabled = saved === undefined || state.pendingFavorites.has(id);
  button.textContent = saved ? "★" : "☆";
  button.setAttribute("aria-pressed", String(Boolean(saved)));
  const label = saved === undefined ? "즐겨찾기 상태 확인 필요" : saved ? "즐겨찾기 해제" : "즐겨찾기 추가";
  button.setAttribute("aria-label", `${button.dataset.postTitle}, ${label}`);
  button.title = label;
}

function syncFavoriteButtons() {
  for (const button of elements.posts.querySelectorAll(".favorite-button")) syncFavoriteButton(button);
}

async function loadFavoritesState(posts, signal) {
  const ids = posts.map(post => post.post_id).filter(id => Number.isSafeInteger(id) && id > 0);
  if (!ids.length || !hasSecretLinkSession()) return;
  const revision = state.favoritesRevision;
  try {
    const payload = await fetchGameNewsJson(`/api/favorites?ids=${ids.join(",")}`, { signal });
    if (signal.aborted) return;
    // A concurrent write may have overtaken this read. Obtain a fresh state before enabling controls.
    if (revision !== state.favoritesRevision) return loadFavoritesState(posts, signal);
    const saved = new Set(payload.post_ids);
    for (const id of ids) {
      if (!state.pendingFavorites.has(id)) state.favorites.set(id, saved.has(id));
    }
  } catch (error) {
    if (signal.aborted) return;
    for (const id of ids) if (!state.pendingFavorites.has(id)) state.favorites.delete(id);
    if (error.status === 401) loseFavoriteAccess();
    else showFeedbackToast("즐겨찾기 상태를 읽지 못했습니다. 탭을 다시 선택해 주세요.");
  }
}

function loseFavoriteAccess() {
  state.feedbackSession = { authentication: "guest", capabilities: {} };
  state.favorites.clear();
  if (state.target === FAVORITES_TARGET) {
    void selectArchive(DEFAULT_TARGET);
  } else {
    render();
  }
  showFeedbackToast("시크릿 링크 인증이 만료되었습니다. 링크로 다시 접속해 주세요.");
}

async function toggleFavorite(post, button) {
  const id = post.post_id;
  if (!hasSecretLinkSession() || !state.favorites.has(id) || state.pendingFavorites.has(id)) return;
  const saved = !state.favorites.get(id);
  state.pendingFavorites.add(id);
  state.favoritesRevision += 1;
  syncFavoriteButtons();
  try {
    const payload = await postGameNewsJson("/api/favorites", { post_id: id, saved });
    state.favorites.set(id, payload.saved);
    showFeedbackToast(payload.saved ? "공유 즐겨찾기에 저장했습니다." : "공유 즐겨찾기에서 해제했습니다.");
    if (state.target === FAVORITES_TARGET && !payload.saved) {
      // Reload from the start so removing the final item on a page cannot strand navigation.
      state.page = 1;
      state.cursor = "";
      syncStateToUrl();
      state.focusPageContentAfterLoad = true;
      await loadArchive();
    }
  } catch (error) {
    if (error.status === 401) loseFavoriteAccess();
    else showFeedbackToast(error.message || "즐겨찾기 변경에 실패했습니다. 다시 시도해 주세요.");
  } finally {
    state.pendingFavorites.delete(id);
    state.favoritesRevision += 1;
    syncFavoriteButtons();
    if (button.isConnected) button.focus();
  }
}

function renderBoardState(message, actionLabel, action) {
  const row = document.createElement("div");
  row.className = "board-state";
  row.setAttribute("role", "row");

  const cell = document.createElement("div");
  cell.className = "board-state-content";
  cell.setAttribute("role", "cell");

  const description = document.createElement("span");
  description.textContent = message;
  cell.append(description);

  if (actionLabel && action) {
    const button = document.createElement("button");
    button.className = "button button-secondary";
    button.type = "button";
    button.textContent = actionLabel;
    button.addEventListener("click", action);
    cell.append(button);
  }

  row.append(cell);
  elements.posts.append(row);
}

function formatScanWindow(span, hits) {
  if (!Number.isSafeInteger(span?.count) || span.count < 1 || span.count > 512 || span.count < hits) return "";
  const { from, to, count } = span;
  const tally = `${numberFormatter.format(count)}개 중 ${numberFormatter.format(hits)}개 일치`;
  if (![from, to].every(day => typeof day === "string" && /^\d{4}-\d\d-\d\d$/u.test(day)) || from > to) return tally;
  const day = (value, index) => value.slice(index).replaceAll("-", ".");
  const end = from === to ? "" : `~${day(to, from.slice(0, 4) === to.slice(0, 4) ? 5 : 2)}`;
  return `${day(from, 2)}${end} · ${tally}`;
}

function renderResultStatus(view) {
  const total = numberFormatter.format(view.totalPosts);
  const { visible_from: from, visible_to: to } = view.pagination;
  const selectedLabel = state.topicId > 0
    ? String(state.archive?.selected_topic?.label || "").trim()
    : "";

  if (view.pagination.rank_jump) {
    elements.resultCount.textContent = `저장된 글 ${total}개`;
    elements.rangeSummary.textContent = `${numberFormatter.format(view.pagination.page)} / ${numberFormatter.format(view.pagination.last_page)}페이지`;
    return;
  }

  if (view.pagination.bounded_scan) {
    elements.resultCount.textContent = hasActivePostFilters()
      ? `조건에 맞는 글 · 전체 저장 글 ${total}개`
      : `저장된 글 ${total}개`;
    const scanned = formatScanWindow(view.pagination.scan_window, view.posts.length);
    elements.rangeSummary.textContent = scanned || (view.posts.length
      ? `이 구간에서 ${numberFormatter.format(view.posts.length)}개 표시`
      : view.pagination.has_next || view.pagination.has_previous
        ? "이 구간에는 조건에 맞는 글이 없습니다. 이전·다음 구간을 확인해 주세요."
        : "조건에 맞는 글이 없습니다.");
    return;
  }

  if (!view.hasExactFilteredTotal) {
    elements.resultCount.textContent = selectedLabel
      ? `‘${selectedLabel}’ 관련 글 · 전체 저장 글 ${total}개`
      : `조건에 맞는 글 · 전체 저장 글 ${total}개`;
    elements.rangeSummary.textContent = view.posts.length === 0
      ? view.pagination.page === 1
        ? "조건에 맞는 글이 없습니다."
        : "이 페이지에 표시할 글이 없습니다."
      : `${numberFormatter.format(from)}~${numberFormatter.format(to)}번째 글 표시`;
    return;
  }

  const filtered = numberFormatter.format(view.filteredPosts);
  if (selectedLabel) {
    elements.resultCount.textContent =
      `‘${selectedLabel}’ 관련 글 ${filtered}개 · 전체 ${total}개`;
  } else if (view.filteredPosts === view.totalPosts) {
    elements.resultCount.textContent = `저장된 글 ${total}개`;
  } else {
    elements.resultCount.textContent = `전체 ${total}개 중 조건에 맞는 글 ${filtered}개`;
  }

  elements.rangeSummary.textContent =
    view.filteredPosts === 0 ? "표시할 글이 없습니다." : `${filtered}개 중 ${from}~${to} 표시`;
}

function renderPagination(pagination) {
  elements.pagination.replaceChildren();

  if (pagination.mode === "sequential") {
    renderSequentialPagination(pagination);
    return;
  }

  if (pagination.total_pages <= 1) {
    return;
  }

  const pageList = document.createElement("div");
  pageList.className = "pagination-pages";
  pageList.setAttribute("role", "group");
  pageList.setAttribute("aria-label", "페이지 번호");

  elements.pagination.append(createPageJumpForm(pagination.page, pagination.total_pages), pageList);

  for (const entry of getPageSequence(pagination.page, pagination.total_pages)) {
    if (entry === "ellipsis") {
      const ellipsis = document.createElement("span");
      ellipsis.className = "pagination-ellipsis";
      ellipsis.setAttribute("aria-hidden", "true");
      ellipsis.textContent = "…";
      pageList.append(ellipsis);
      continue;
    }

    const button = createPageButton(String(entry), entry, "pagination-page");
    if (entry === pagination.page) {
      button.setAttribute("aria-current", "page");
      button.setAttribute("aria-label", `${entry}페이지, 현재 페이지`);
    } else {
      button.setAttribute("aria-label", `${entry}페이지로 이동`);
    }
    pageList.append(button);
  }

  centerCurrentPage(pageList);
}

function renderSequentialPagination(pagination) {
  if (!pagination.has_previous && !pagination.has_next) {
    return;
  }

  const pageList = document.createElement("div");
  pageList.className = "pagination-pages pagination-sequential";
  pageList.setAttribute("role", "group");
  pageList.setAttribute("aria-label", "글 목록 구간 이동");

  const previous = createCursorPageButton(
    "이전",
    pagination.previous_cursor,
    pagination.page - 1,
    "pagination-previous"
  );
  previous.disabled = !pagination.has_previous;
  previous.setAttribute("aria-label", "이전 구간으로 이동");

  const current = document.createElement("span");
  current.className = "pagination-current";
  current.setAttribute("aria-current", "page");
  current.textContent = `${numberFormatter.format(pagination.page)}페이지`;

  const next = createCursorPageButton(
    "다음",
    pagination.next_cursor,
    pagination.page + 1,
    "pagination-next"
  );
  next.disabled = !pagination.has_next;
  next.setAttribute("aria-label", "다음 구간으로 이동");

  if (pagination.last_page > 1) {
    pageList.append(createPageButton("처음", 1, "pagination-first"));
  }
  pageList.append(previous);
  const ranked = pagination.rank_jump && pagination.last_page > QUICK_PAGE_COUNT + 1;
  const quickCount = pagination.quick_page_count ?? Math.min(QUICK_PAGE_COUNT,
    quickPageCursors.endPage ?? (pagination.has_next ? QUICK_PAGE_COUNT : pagination.page));
  const start = ranked ? Math.max(1, pagination.page - PAGE_WINDOW_RADIUS) : 1;
  const end = ranked ? Math.min(pagination.last_page, pagination.page + PAGE_WINDOW_RADIUS) : quickCount;
  for (let page = start; page <= end; page += 1) {
    const jump = ranked && page > QUICK_PAGE_COUNT;
    const button = createPageButton(String(page), page, "pagination-page", jump);
    button.setAttribute("aria-label", `${page}페이지${page === pagination.page ? ", 현재 페이지" : "로 이동"}`);
    if (page === pagination.page) button.setAttribute("aria-current", "page");
    pageList.append(button);
  }
  if (pagination.page > end) pageList.append(current);
  pageList.append(next);
  if (pagination.last_page > 1) {
    // The cached last page can become an interior page after a collection.
    // Ask for the server-clamped end and replace the URL with its actual page.
    pageList.append(createPageButton("마지막", Number.MAX_SAFE_INTEGER, "pagination-last"));
  }
  if (ranked) {
    pageList.classList.add("pagination-ranked");
    elements.pagination.append(createPageJumpForm(pagination.page, pagination.last_page, true));
  }
  elements.pagination.append(pageList);
}

function centerCurrentPage(pageList) {
  const currentPage = pageList.querySelector('[aria-current="page"]');
  if (
    !currentPage ||
    typeof window.matchMedia !== "function" ||
    !window.matchMedia("(max-width: 520px)").matches
  ) {
    return;
  }

  window.requestAnimationFrame(() => {
    const listBounds = pageList.getBoundingClientRect();
    const pageBounds = currentPage.getBoundingClientRect();
    pageList.scrollLeft +=
      pageBounds.left - listBounds.left - (listBounds.width - pageBounds.width) / 2;
  });
}

function restorePageChangeFocus() {
  if (!state.focusPageContentAfterLoad) {
    return;
  }

  state.focusPageContentAfterLoad = false;
  elements.archiveTitle.focus({ preventScroll: true });
}

function restoreArchiveTabFocus() {
  if (!state.focusArchiveTabAfterLoad) {
    return;
  }

  state.focusArchiveTabAfterLoad = false;
  // After switching from deep in a list, show the new board from its
  // heading. A switch at the top should leave the masthead in view.
  const navigation = elements.archiveTabs.parentElement;
  if (elements.archiveTitle.getBoundingClientRect().top < navigation.getBoundingClientRect().bottom) {
    elements.archiveTitle.scrollIntoView({ block: "start" });
  }
  const selectedTab = elements.archiveTabs.querySelector('[role="tab"][aria-selected="true"]');
  selectedTab?.focus({ preventScroll: true });
}

function createPageButton(label, page, className, jump = false) {
  const button = document.createElement("button");
  button.className = `pagination-button ${className}`;
  button.type = "button";
  button.textContent = label;
  button.addEventListener("click", () => {
    if (button.getAttribute("aria-current") !== "page") goToPage(page, jump);
  });
  return button;
}

function createCursorPageButton(label, cursor, page, className) {
  const button = document.createElement("button");
  button.className = `pagination-button ${className}`;
  button.type = "button";
  button.textContent = label;
  button.addEventListener("click", () => {
    if (cursor) {
      goToCursor(cursor, page);
    } else {
      goToPage(page);
    }
  });
  return button;
}

function createPageJumpForm(currentPage, totalPages, useRank = false) {
  const form = document.createElement("form");
  form.className = "pagination-jump";
  form.noValidate = true;
  form.setAttribute("aria-label", "페이지 직접 이동");

  const input = document.createElement("input");
  input.className = "pagination-jump-input";
  input.id = "pagination-jump-input";
  input.name = "page";
  input.type = "number";
  input.inputMode = "numeric";
  input.autocomplete = "off";
  input.addEventListener("focus", () => input.select());
  input.min = "1";
  input.max = String(totalPages);
  input.step = "1";
  input.required = true;
  input.value = String(currentPage);
  input.setAttribute(
    "aria-label",
    `이동할 페이지, 1부터 ${numberFormatter.format(totalPages)}까지`
  );

  const submit = document.createElement("button");
  submit.className = "pagination-button pagination-jump-button";
  submit.type = "submit";
  submit.textContent = "가기";

  input.addEventListener("input", () => input.setCustomValidity(""));
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submit.click();
    }
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const page = parsePageJump(input.value, totalPages);
    if (page === null) {
      input.setCustomValidity(
        `1부터 ${numberFormatter.format(totalPages)} 사이의 정수를 입력하세요.`
      );
      input.reportValidity();
      return;
    }

    input.setCustomValidity("");
    if (page === currentPage && !(useRank && state.cursor && page > QUICK_PAGE_COUNT && page < totalPages)) {
      input.focus();
      return;
    }

    goToPage(page, useRank && page > QUICK_PAGE_COUNT);
  });

  form.append(input, submit);
  return form;
}

function getPageSequence(currentPage, totalPages) {
  if (totalPages <= PAGE_WINDOW_RADIUS * 2 + 1) {
    return Array.from({ length: totalPages }, (_, index) => index + 1);
  }

  const windowStart = Math.max(1, currentPage - PAGE_WINDOW_RADIUS);
  const windowEnd = Math.min(totalPages, currentPage + PAGE_WINDOW_RADIUS);
  const pages = new Set([1, totalPages]);

  for (let page = windowStart; page <= windowEnd; page += 1) {
    pages.add(page);
  }

  const sortedPages = Array.from(pages)
    .filter((page) => Number.isInteger(page) && page >= 1 && page <= totalPages)
    .sort((left, right) => left - right);
  const sequence = [];

  for (const page of sortedPages) {
    const previousPage = sequence[sequence.length - 1];
    if (typeof previousPage === "number") {
      const gap = page - previousPage;
      if (gap === 2) {
        sequence.push(previousPage + 1);
      } else if (gap > 2) {
        sequence.push("ellipsis");
      }
    }
    sequence.push(page);
  }

  return sequence;
}

function parsePageJump(value, totalPages) {
  const normalized = String(value ?? "").trim();
  if (!/^\d+$/.test(normalized)) {
    return null;
  }

  const page = Number(normalized);
  return Number.isSafeInteger(page) && page >= 1 && page <= totalPages ? page : null;
}

function goToPage(page, rankJump = false) {
  state.page = Math.max(1, page);
  state.cursor = "";
  state.rankJump = rankJump;
  state.focusPageContentAfterLoad = true;
  syncStateToUrl({ replace: false });
  loadArchive();
  elements.archiveTitle.scrollIntoView({ block: "start" });
}

function goToCursor(cursor, page) {
  state.cursor = String(cursor || "");
  state.rankJump = false;
  state.page = Math.max(1, page);
  state.focusPageContentAfterLoad = true;
  syncStateToUrl({ replace: false });
  loadArchive();
  elements.archiveTitle.scrollIntoView({ block: "start" });
}

function comparePosts(left, right) {
  if (state.sortBy === "added") {
    return normalizePositiveNumber(right.post_id, 0) - normalizePositiveNumber(left.post_id, 0);
  }
  if (state.sortBy === "first_published_at") {
    return compareDate(right.first_published_at, left.first_published_at)
      || normalizePositiveNumber(right.post_id, 0) - normalizePositiveNumber(left.post_id, 0);
  }
  if (state.sortBy === "upvotes") {
    return (
      normalizeSignedInteger(right.upvotes, 0) - normalizeSignedInteger(left.upvotes, 0) ||
      compareDate(right.created_at, left.created_at) ||
      compareExternalId(right.external_post_id, left.external_post_id)
    );
  }

  if (state.sortBy === "comments") {
    return (
      normalizeNonNegativeNumber(right.comments, 0) - normalizeNonNegativeNumber(left.comments, 0) ||
      compareDate(right.created_at, left.created_at) ||
      compareExternalId(right.external_post_id, left.external_post_id)
    );
  }

  return (
    compareDate(right.created_at, left.created_at) ||
    compareExternalId(right.external_post_id, left.external_post_id)
  );
}

function compareDate(left, right) {
  return getDateTime(left) - getDateTime(right);
}

function compareExternalId(left, right) {
  return normalizeNonNegativeNumber(left, 0) - normalizeNonNegativeNumber(right, 0);
}

function bindEvents() {
  let refreshTimer;
  elements.refreshList?.addEventListener("click", async () => {
    if (state.activeRequest || state.initializingFilters || state.target === FAVORITES_TARGET) return;
    window.clearTimeout(refreshTimer);
    elements.refreshList.removeAttribute("data-done");
    elements.refreshNote.textContent = "";
    elements.refreshList.setAttribute("aria-busy", "true");
    try {
      if (await loadArchive({ refresh: true })) {
        elements.refreshList.setAttribute("data-done", "");
        elements.refreshNote.textContent = "현재 목록을 다시 확인했습니다.";
        refreshTimer = window.setTimeout(() => {
          elements.refreshList.removeAttribute("data-done");
          elements.refreshNote.textContent = "";
        }, 1800);
      }
    } finally {
      elements.refreshList.removeAttribute("aria-busy");
    }
  });
  bindReadingControls();
  elements.periodApply?.addEventListener("click", () => applyPeriod(false));
  elements.periodPresets?.addEventListener("click", event => {
    const button = event.target.closest("button[data-days]");
    if (button) applyRecentPeriod(Number(button.dataset.days));
  });
  elements.periodClear?.addEventListener("click", () => applyPeriod(true));
  elements.periodChip?.addEventListener("click", () => {
    applyPeriod(true);
    elements.filterToggle.focus({ preventScroll: true });
  });
  elements.aiMaterial?.addEventListener("change", scheduleFilterUpdate);
  elements.addedOrder?.addEventListener("click", () => {
    elements.sortSelect.value = elements.sortSelect.value === "added" ? defaultSortForTarget() : "added";
    scheduleFilterUpdate();
  });
  elements.searchInput.addEventListener("compositionstart", handleSearchCompositionStart);
  elements.searchInput.addEventListener("compositionend", handleSearchCompositionEnd);
  elements.searchInput.addEventListener("input", () => {
    elements.searchInput.setCustomValidity(archiveSearchError(elements.searchInput.value));
  });
  elements.filterForm.addEventListener("input", handleFilterControlUpdate);
  elements.filterForm.addEventListener("change", handleFilterControlUpdate);
  elements.filterForm.addEventListener("reset", () => {
    window.requestAnimationFrame(resetFilters);
  });
  elements.filterToggle.addEventListener("click", () => {
    const expanded = elements.filterToggle.getAttribute("aria-expanded") === "true";
    setFiltersExpanded(!expanded);
  });

  elements.runsOpen.addEventListener("click", openRunsDrawer);
  elements.runsClose.addEventListener("click", () => elements.runsDrawer.close());
  elements.runsDrawer.addEventListener("click", (event) => {
    if (event.target === elements.runsDrawer) {
      elements.runsDrawer.close();
    }
  });
  elements.runsDrawer.addEventListener("close", () => {
    if (elements.runsDrawer.open) return;
    runsController?.abort();
    elements.runsOpen.setAttribute("aria-expanded", "false");
    elements.runsOpen.focus();
  });
  elements.topicPanelToggle.addEventListener("click", () => {
    if (isCompactTopicPanel()) {
      setTopicPanelExpanded(!state.topicPanelExpanded);
    }
  });
  elements.topicClear.addEventListener("click", () => applyTopicFilter(0));
  if (typeof window.matchMedia === "function") {
    const topicPanelMedia = window.matchMedia(COMPACT_TOPIC_PANEL_QUERY);
    topicPanelMedia.addEventListener?.("change", syncTopicPanelForViewport);
  }
  for (const button of [elements.rulesOpen, ...elements.dcRulesTools.querySelectorAll('[aria-controls="rules-dialog"]')]) {
    button.addEventListener("click", () => openRulesDialog(button));
  }
  elements.dcExcludedOpen.addEventListener("click", openDcExcludedDialog);
  elements.dcExcludedClose.addEventListener("click", closeDcExcludedDialog);
  elements.dcExcludedDialog.addEventListener("click", event => {
    if (event.target === elements.dcExcludedDialog) closeDcExcludedDialog();
  });
  elements.dcExcludedDialog.addEventListener("close", () => {
    if (!elements.dcExcludedDialog.open) clearDcExcludedView();
  });
  elements.dcExcludedMore.addEventListener("click", loadDcExcludedPage);
  window.addEventListener("pagehide", closeDcExcludedDialog);
  bindAiCriteriaEvents();
  elements.rulesClose.addEventListener("click", requestCloseRulesDialog);
  elements.rulesDialog.addEventListener("click", (event) => {
    if (event.target === elements.rulesDialog) {
      requestCloseRulesDialog();
    }
  });
  elements.rulesDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    requestCloseRulesDialog();
  });
  elements.rulesDialog.addEventListener("close", () => {
    ruleLoadSequence++;
    ruleOpener?.focus({ preventScroll: true });
  });
  elements.preferenceForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void savePreferenceDocument();
  });
  elements.preferenceDocument.addEventListener("input", syncPreferenceEditor);
  elements.preferenceClear.addEventListener("click", clearPreferenceDocumentDraft);
  elements.preferenceReset.addEventListener("click", resetPreferenceDocumentDraft);
  elements.hiddenOpen.addEventListener("click", openHiddenDialog);
  elements.hiddenClose.addEventListener("click", () => elements.hiddenDialog.close());
  elements.hiddenDialog.addEventListener("click", (event) => {
    if (event.target === elements.hiddenDialog) {
      elements.hiddenDialog.close();
    }
  });
  elements.feedbackDialogClose.addEventListener("click", () => {
    elements.feedbackDialog.close();
  });
  elements.feedbackDialog.addEventListener("click", (event) => {
    if (event.target === elements.feedbackDialog) {
      elements.feedbackDialog.close();
    }
  });
  elements.feedbackDialog.addEventListener("close", () => {
    const trigger = state.feedbackDialogTrigger;
    state.feedbackDialogPost = null;
    state.feedbackDialogTrigger = null;
    elements.feedbackDialogToolbar.replaceChildren();
    elements.feedbackDialogToolbar.removeAttribute("data-post-key");
    if (trigger?.isConnected) {
      trigger.focus({ preventScroll: true });
    }
  });
  elements.feedbackDialogToolbar.addEventListener("keydown", handleFeedbackToolbarKeydown);
  elements.feedbackUndo.addEventListener("click", () => {
    const undoAction = state.undoAction;
    if (typeof undoAction !== "function") {
      return;
    }
    state.undoAction = null;
    elements.feedbackUndo.disabled = true;
    Promise.resolve(undoAction())
      .catch((error) => showFeedbackToast(`실행 취소에 실패했습니다: ${error.message}`))
      .finally(() => {
        elements.feedbackUndo.disabled = false;
      });
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      for (const dialog of [
        elements.runsDrawer,
        elements.feedbackDialog,
        elements.hiddenDialog,
        elements.aiCriteriaDialog,
      ]) {
        if (dialog.open) {
          event.preventDefault();
          dialog.close();
          break;
        }
      }
    }
  });
  window.addEventListener("popstate", () => {
    cancelFilterUpdate();
    hydrateStateFromUrl();
    state.focusPageContentAfterLoad = false;
    state.focusArchiveTabAfterLoad = false;
    writeStateToControls();
    setFiltersExpanded(false);
    loadArchive();
  });
}

function handleSearchCompositionStart() {
  searchComposing = true;
  window.clearTimeout(state.filterTimer);
}

function handleSearchCompositionEnd(event) {
  searchComposing = false;
  handleFilterControlUpdate(event);
}

// A range can take two date-picker changes. Only an explicit application
// commits it, even when another filter is debouncing or identity is loading.
let periodEditing = false;
let pendingPeriod;

function applyRecentPeriod(days, now = Date.now()) {
  if (![1, 7, 30].includes(days)) return;
  elements.periodFrom.value = koreanArchiveDate(now - (days - 1) * 86_400_000);
  elements.periodTo.value = koreanArchiveDate(now);
  applyPeriod(false);
}

function applyPeriod(clear) {
  const { periodFrom: from, periodTo: to, periodError: error } = elements;
  if (clear) from.value = to.value = "";
  const value = archivePeriod(new URLSearchParams({ from: from.value, to: to.value }));
  if (!from.validity.valid || !to.validity.valid || value === false) {
    const reversed = from.value && to.value && from.value > to.value;
    error.textContent = reversed ? "종료일은 시작일과 같거나 더 늦어야 합니다." : "입력한 날짜를 확인해 주세요.";
    (reversed || from.validity.valid ? to : from).focus();
    return;
  }
  error.textContent = "";
  pendingPeriod = value;
  periodEditing = true;
  if (value) {
    setFiltersExpanded(false);
    elements.filterToggle.focus();
  }
  scheduleFilterUpdate();
}

function handleFilterControlUpdate(event) {
  if (event.target && (event.target === elements.periodFrom || event.target === elements.periodTo)) {
    periodEditing = true;
    elements.periodError.textContent = "";
    return;
  }
  if (event.target?.matches?.("input[data-archive-filter-key]")) {
    state.pendingArchiveFilterSave = true;
  }
  if (searchComposing || event.isComposing) {
    window.clearTimeout(state.filterTimer);
    return;
  }
  scheduleFilterUpdate();
}

function setFiltersExpanded(expanded) {
  elements.filterShell.classList.toggle("is-filter-expanded", expanded);
  elements.filterToggle.setAttribute("aria-expanded", String(expanded));
  elements.filterToggleState.textContent = expanded ? "접기" : "펼치기";
}

function cancelFilterUpdate() {
  window.clearTimeout(state.filterTimer);
  pendingPeriod = undefined;
  periodEditing = false;
  state.filtersEdited = false;
  state.pendingArchiveFilterSave = false;
}

function commitFilterControls({ readExclusions = true } = {}) {
  const previousKey = archiveFilterKey();
  const previousCursor = state.cursor;
  state.filtersEdited = false;
  if (pendingPeriod !== undefined) {
    state.period = pendingPeriod;
    pendingPeriod = undefined;
    periodEditing = false;
  }
  readStateFromControls({ readExclusions });
  syncAddedOrder();
  if (archiveFilterKey() === previousKey) {
    // Blur and whitespace-only edits preserve the current page.
    state.cursor = previousCursor;
    return false;
  }
  state.page = 1;
  state.cursor = "";
  state.rankJump = false;
  state.focusPageContentAfterLoad = false;
  syncStateToUrl();
  return true;
}

function scheduleFilterUpdate() {
  state.filtersEdited = true;
  window.clearTimeout(state.filterTimer);
  if (state.initializingFilters) return;
  state.filterTimer = window.setTimeout(() => {
    const shouldSaveArchiveFilter = state.pendingArchiveFilterSave;
    state.pendingArchiveFilterSave = false;
    if (!commitFilterControls()) return;
    loadArchive();
    if (shouldSaveArchiveFilter) {
      queueArchiveFilterPreferenceSave();
    }
  }, 180);
}

function resetFilters() {
  cancelFilterUpdate();
  const shouldSaveArchiveFilter = canUseArchiveFilter()
    && state.excludedArchiveKeys.size > 0;
  Object.assign(state, DEFAULT_STATE);
  state.sortBy = defaultSortForTarget();
  if (canUseArchiveFilter()) {
    state.excludedArchiveKeys = new Set();
    state.pendingArchiveFilterSave = false;
  }
  state.focusPageContentAfterLoad = false;
  writeStateToControls();
  syncStateToUrl();
  loadArchive();
  if (shouldSaveArchiveFilter) {
    queueArchiveFilterPreferenceSave();
  }
}

let runsController = null;

async function openRunsDrawer() {
  if (typeof elements.runsDrawer.showModal !== "function" || state.target === FAVORITES_TARGET) return;
  elements.runsDrawer.showModal();
  elements.runsOpen.setAttribute("aria-expanded", "true");
  elements.runsClose.focus();
  const target = state.target;
  const archive = state.archive;
  if (archive?.target === target && !archive.runs_deferred && Array.isArray(archive.runs)) {
    renderRuns(archive.runs);
    return;
  }
  runsController?.abort();
  const controller = new AbortController();
  runsController = controller;
  elements.runs.textContent = "수집 기록을 불러오는 중입니다.";
  try {
    const refresh = archiveCacheBypassActive();
    const response = await fetch(`/api/archive?target=${encodeURIComponent(target)}&view=runs`, {
      signal: controller.signal,
      cache: refresh ? "no-store" : "default",
      headers: refresh ? { "x-tc-refresh": "1" } : {},
    });
    if (!response.ok) throw new Error("Collection history unavailable");
    const payload = await response.json();
    if (controller.signal.aborted || target !== state.target) return;
    if (payload.target !== target || !Array.isArray(payload.runs)) throw new Error("Invalid collection history");
    renderRuns(payload.runs);
    elements.runCount.hidden = false;
    elements.runCount.textContent = numberFormatter.format(payload.runs.length);
  } catch {
    if (!controller.signal.aborted && target === state.target) {
      elements.runs.textContent = "수집 기록을 불러오지 못했습니다. 창을 닫고 다시 열어 주세요.";
    }
  } finally {
    if (runsController === controller) runsController = null;
  }
}

function canReadAiCriteria() {
  return state.target === AI_PRACTICE_TARGET
    && ["authenticated", "admin"].includes(state.feedbackSession?.authentication);
}

function clearAiCriteriaDocument() {
  state.aiCriteriaRequestId += 1;
  state.aiCriteriaController?.abort();
  state.aiCriteriaController = null;
  state.aiCriteriaSession = null;
  elements.aiCriteriaDocument.textContent = "";
  elements.aiCriteriaMeta.textContent = "";
  elements.aiCriteriaStatus.textContent = "";
  elements.aiCriteriaDocument.setAttribute("aria-busy", "false");
  elements.aiCriteriaOpen.setAttribute("aria-expanded", "false");
}

function closeAiCriteriaDialog() {
  clearAiCriteriaDocument();
  if (elements.aiCriteriaDialog.open) elements.aiCriteriaDialog.close();
}

function bindAiCriteriaEvents() {
  elements.aiCriteriaOpen.addEventListener("click", () => { void openAiCriteriaDialog(); });
  elements.aiCriteriaClose.addEventListener("click", closeAiCriteriaDialog);
  elements.aiCriteriaDialog.addEventListener("click", (event) => {
    if (event.target === elements.aiCriteriaDialog) closeAiCriteriaDialog();
  });
  elements.aiCriteriaDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeAiCriteriaDialog();
  });
  elements.aiCriteriaDialog.addEventListener("close", () => {
    if (elements.aiCriteriaDialog.open) return;
    clearAiCriteriaDocument();
    if (elements.aiCriteriaOpen.isConnected && !elements.aiCriteriaTools.hidden) {
      elements.aiCriteriaOpen.focus({ preventScroll: true });
    }
  });
}

async function openAiCriteriaDialog() {
  if (!canReadAiCriteria() || elements.aiCriteriaDialog.open
      || typeof elements.aiCriteriaDialog.showModal !== "function") return;
  clearAiCriteriaDocument();
  const requestId = state.aiCriteriaRequestId;
  const session = state.feedbackSession;
  const controller = new AbortController();
  state.aiCriteriaController = controller;
  state.aiCriteriaSession = session;
  const isCurrent = () => requestId === state.aiCriteriaRequestId
    && elements.aiCriteriaDialog.open && canReadAiCriteria()
    && state.feedbackSession === session;
  elements.aiCriteriaDialog.showModal();
  elements.aiCriteriaOpen.setAttribute("aria-expanded", "true");
  elements.aiCriteriaDocument.setAttribute("aria-busy", "true");
  elements.aiCriteriaStatus.textContent = "선정 기준을 불러오는 중입니다.";
  elements.aiCriteriaClose.focus({ preventScroll: true });
  try {
    const payload = await fetchGameNewsJson("/api/ai-practice/criteria", { signal: controller.signal });
    if (!isCurrent()) return;
    const criteria = payload?.document;
    const updatedAt = new Date(criteria?.updated_at);
    if (typeof criteria?.content !== "string" || !criteria.content.trim()
        || Array.from(criteria.content).length > 6000
        || !Number.isSafeInteger(criteria.revision) || criteria.revision < 0
        || typeof criteria.updated_at !== "string" || !Number.isFinite(updatedAt.getTime())) {
      throw new Error("선정 기준 응답을 확인할 수 없습니다.");
    }
    elements.aiCriteriaDocument.textContent = criteria.content;
    elements.aiCriteriaMeta.textContent = `수정 ${updatedAt.toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })} · 버전 ${numberFormatter.format(criteria.revision)}`;
    elements.aiCriteriaStatus.textContent = "";
  } catch (error) {
    if (!isCurrent()) return;
    if (error.status === 401 || error.status === 403) {
      state.feedbackSession = { authentication: "guest", capabilities: {} };
      applyContentKindMode();
      showFeedbackToast("선정 기준을 볼 수 있는 인증이 만료되었습니다. 다시 접속해 주세요.");
      return;
    }
    elements.aiCriteriaStatus.textContent = "선정 기준을 불러오지 못했습니다. 닫았다가 다시 열어 주세요.";
  } finally {
    if (requestId === state.aiCriteriaRequestId) {
      state.aiCriteriaController = null;
      elements.aiCriteriaDocument.setAttribute("aria-busy", "false");
    }
  }
}

let ruleOpener;
let ruleLoadSequence = 0;
function ruleResource() {
  return ruleOpener?.id?.startsWith("dc-") ? ruleOpener.id : "preferences";
}
function openRulesDialog(button) {
  if (typeof elements.rulesDialog.showModal !== "function") {
    return;
  }
  ruleOpener = button;
  const game = ruleResource() === "preferences";
  const exclusions = ruleResource() === "dc-exclusions";
  document.querySelector("#rules-title").textContent = game ? "게임 뉴스 선호 전문" : exclusions ? "DC갤 배제 규칙" : "DC갤 선호 규칙";
  document.querySelector("#rules-description").textContent = game ? "다음 수집에서 필터가 참고할 소유자 선호를 한 문서로 관리합니다." : exclusions ? "두 갤러리에서 본문의 주된 내용으로 제외할 기준을 정합니다." : "두 갤러리에서 추가로 발굴할 글의 기준을 정합니다.";
  document.querySelector("#rules-hint").textContent = game ? "저장한 전문은 다음 수집부터 적용되며 기존 기사는 다시 분류하지 않습니다. 기사 평가와 숨김은 별도의 약한 참고 신호로 사용됩니다." : "저장하면 다음 판정부터 두 갤러리에 함께 적용됩니다.";
  elements.preferenceDocument.placeholder = game ? "예: LCK 관련 기사는 역대급 이벤트가 아니라면 수집하지 않는다." : "";
  elements.preferenceDocument.value = "";
  elements.rulesDialog.showModal();
  elements.rulesStatus.textContent = "선호 전문을 불러오는 중입니다.";
  state.preferenceDocument.loaded = false;
  syncPreferenceEditor();
  void refreshPreferenceDocument();
}

function requestCloseRulesDialog() {
  if (state.preferenceSaving) return;
  if (
    isPreferenceDocumentDirty()
    && !window.confirm("저장하지 않은 선호 전문 변경을 버리고 닫을까요?")
  ) {
    return;
  }
  elements.rulesDialog.close();
}

function isPreferenceDocumentDirty() {
  return state.preferenceDocument.loaded
    && elements.preferenceDocument.value !== state.preferenceDocument.content;
}

function syncPreferenceEditor() {
  const value = String(elements.preferenceDocument.value || "");
  const loaded = state.preferenceDocument.loaded;
  const dirty = isPreferenceDocumentDirty();
  const disabled = !loaded || state.preferenceSaving;
  elements.preferenceCount.textContent = numberFormatter.format(value.length);
  elements.preferenceDocument.disabled = disabled;
  elements.preferenceSave.disabled = disabled || !dirty;
  elements.preferenceReset.disabled = disabled || !dirty;
  elements.preferenceClear.disabled = disabled || !value;
}

function renderPreferenceDocument(document) {
  const content = typeof document?.content === "string" ? document.content : "";
  const version = Number(document?.version);
  const maxLength = Number(document?.max_length);
  state.preferenceDocument = {
    content,
    version: Number.isSafeInteger(version) && version >= 0 ? version : 0,
    updatedAt: document?.updated_at || null,
    maxLength: Number.isSafeInteger(maxLength) && maxLength > 0 ? maxLength : 1000,
    loaded: true,
  };
  elements.preferenceDocument.maxLength = state.preferenceDocument.maxLength;
  elements.preferenceDocument.value = content;
  const savedAt = getDateTime(state.preferenceDocument.updatedAt);
  elements.preferenceUpdated.textContent = state.preferenceDocument.version
    ? `마지막 저장 ${dateTimeFormatter.format(savedAt)} · 버전 ${numberFormatter.format(state.preferenceDocument.version)}`
    : "아직 저장된 선호 전문이 없습니다.";
  syncPreferenceEditor();
}

async function refreshPreferenceDocument() {
  const sequence = ++ruleLoadSequence;
  try {
    const payload = await fetchGameNewsJson(`/api/game-news/${ruleResource()}`);
    if (sequence !== ruleLoadSequence) return;
    renderPreferenceDocument(payload?.document);
    elements.rulesStatus.textContent = state.preferenceDocument.content
      ? "표시된 전문 전체가 현재 적용 중입니다."
      : "현재 선호 전문이 비어 있습니다.";
    elements.preferenceDocument.focus();
  } catch (error) {
    if (sequence !== ruleLoadSequence) return;
    elements.rulesStatus.textContent = `선호 전문을 불러오지 못했습니다: ${error.message}`;
    state.preferenceDocument.loaded = false;
    syncPreferenceEditor();
    elements.rulesClose.focus();
  }
}

function clearPreferenceDocumentDraft() {
  elements.preferenceDocument.value = "";
  syncPreferenceEditor();
  elements.rulesStatus.textContent = "저장을 누르면 선호 전문이 비워집니다.";
  elements.preferenceDocument.focus();
}

function resetPreferenceDocumentDraft() {
  elements.preferenceDocument.value = state.preferenceDocument.content;
  syncPreferenceEditor();
  elements.rulesStatus.textContent = "저장된 내용으로 되돌렸습니다.";
  elements.preferenceDocument.focus();
}

async function savePreferenceDocument() {
  if (!isPreferenceDocumentDirty() || state.preferenceSaving) {
    return;
  }
  state.preferenceSaving = true;
  syncPreferenceEditor();
  elements.rulesStatus.textContent = "선호 전문을 저장하는 중입니다.";
  try {
    const payload = await postGameNewsJson(`/api/game-news/${ruleResource()}`, {
      content: elements.preferenceDocument.value,
      base_version: state.preferenceDocument.version,
      idempotency_key: createRequestKey("preference-document"),
    });
    renderPreferenceDocument(payload?.document);
    elements.rulesStatus.textContent = state.preferenceDocument.content
      ? "선호 전문을 저장했습니다. 다음 수집부터 적용합니다."
      : "선호 전문을 비웠습니다. 다음 수집부터 명시 규칙 없이 판단합니다.";
    elements.preferenceDocument.focus();
  } catch (error) {
    elements.rulesStatus.textContent = `선호 전문을 저장하지 못했습니다: ${error.message}`;
  } finally {
    state.preferenceSaving = false;
    syncPreferenceEditor();
  }
}

function clearDcExcludedView() {
  state.dcExcludedView?.controller.abort();
  state.dcExcludedView = null;
  elements.dcExcludedList.replaceChildren();
  elements.dcExcludedStatus.textContent = "";
  elements.dcExcludedMore.hidden = true;
}

function closeDcExcludedDialog() {
  clearDcExcludedView();
  if (elements.dcExcludedDialog.open) elements.dcExcludedDialog.close();
}

function openDcExcludedDialog() {
  if (elements.dcRulesTools.hidden || !state.feedbackSession?.capabilities?.manage_rules) return;
  clearDcExcludedView();
  state.dcExcludedView = {
    target: state.target, session: state.feedbackSession, controller: new AbortController(), cursor: null,
  };
  elements.dcExcludedDialog.showModal();
  void loadDcExcludedPage();
}

async function loadDcExcludedPage() {
  const view = state.dcExcludedView;
  if (!view || !elements.dcExcludedDialog.open) return;
  elements.dcExcludedMore.hidden = true;
  elements.dcExcludedStatus.textContent = "불러오는 중입니다.";
  const params = new URLSearchParams({ target: view.target });
  if (view.cursor) params.set("cursor", view.cursor);
  try {
    const payload = await fetchGameNewsJson(`/api/game-news/dc-excluded-posts?${params}`, {
      signal: view.controller.signal,
    });
    if (state.dcExcludedView !== view || !elements.dcExcludedDialog.open) return;
    for (const post of payload.items) {
      const url = getSafeHttpUrl(post.post_url);
      if (!url) continue;
      const link = document.createElement("a");
      link.href = url;
      link.textContent = post.title;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      const item = document.createElement("li");
      item.append(link);
      elements.dcExcludedList.append(item);
    }
    view.cursor = payload.next_cursor;
    elements.dcExcludedStatus.textContent = elements.dcExcludedList.childElementCount ? ""
      : view.cursor ? "이 구간에 표시할 글이 없습니다." : "기록된 배제 글이 없습니다.";
    elements.dcExcludedMore.textContent = "더 보기";
    elements.dcExcludedMore.hidden = !view.cursor;
  } catch (error) {
    if (state.dcExcludedView !== view || !elements.dcExcludedDialog.open) return;
    if (error.status === 401 || error.status === 403) {
      state.feedbackSession = { authentication: "guest", capabilities: {} };
      applyContentKindMode();
      showFeedbackToast("인증이 만료됐습니다. 시크릿 링크로 다시 접속해 주세요.");
      return;
    }
    elements.dcExcludedStatus.textContent = "배제한 글을 불러오지 못했습니다.";
    elements.dcExcludedMore.textContent = "다시 시도";
    elements.dcExcludedMore.hidden = false;
  }
}

function openHiddenDialog() {
  if (typeof elements.hiddenDialog.showModal !== "function") {
    return;
  }
  elements.hiddenDialog.showModal();
  elements.hiddenStatus.textContent = "숨긴 글을 불러오는 중입니다.";
  void refreshHiddenItems();
}

async function refreshHiddenItems() {
  try {
    const payload = await fetchGameNewsJson("/api/game-news/hidden");
    const items = Array.isArray(payload?.items) ? payload.items : [];
    elements.hiddenCount.textContent = numberFormatter.format(items.length);
    renderHiddenItems(items);
    elements.hiddenStatus.textContent = items.length
      ? `숨긴 글 ${numberFormatter.format(items.length)}개`
      : "숨긴 글이 없습니다.";
  } catch (error) {
    elements.hiddenStatus.textContent = `숨긴 글을 불러오지 못했습니다: ${error.message}`;
    elements.hiddenList.replaceChildren();
  }
}

function invalidateHiddenCount() {
  hiddenCountGeneration += 1;
  hiddenCountRequest = null;
}

function refreshHiddenCount() {
  if (hiddenCountRequest) return hiddenCountRequest;
  const generation = hiddenCountGeneration;
  const request = fetchGameNewsJson("/api/game-news/hidden?count_only=1")
    .then((payload) => {
      if (generation === hiddenCountGeneration) {
        elements.hiddenCount.textContent = numberFormatter.format(
          normalizeNonNegativeNumber(payload?.count, 0)
        );
      }
    })
    .catch(() => {
      if (generation === hiddenCountGeneration) elements.hiddenCount.textContent = "-";
    })
    .finally(() => {
      if (hiddenCountRequest === request) hiddenCountRequest = null;
    });
  // Share only an in-flight read; never extend the freshness of private data.
  hiddenCountRequest = request;
  return request;
}

function renderHiddenItems(items) {
  elements.hiddenList.replaceChildren();
  for (const post of items) {
    const postKey = normalizeFeedbackKey(post?.post_key);
    if (!postKey) {
      continue;
    }
    const item = document.createElement("div");
    item.className = "management-item";
    const copy = document.createElement("div");
    copy.className = "management-item-copy";
    const title = document.createElement("p");
    const safeUrl = getSafeHttpUrl(post.post_url);
    if (safeUrl) {
      const link = document.createElement("a");
      link.href = safeUrl;
      link.target = "_blank";
      link.rel = "noreferrer noopener";
      link.textContent = String(post.title || "제목 없음");
      title.append(link);
    } else {
      title.textContent = String(post.title || "제목 없음");
    }
    const meta = document.createElement("p");
    meta.className = "management-item-meta";
    meta.textContent = String(post.subject || "주제 없음");
    copy.append(title, meta);
    const restore = document.createElement("button");
    restore.className = "button button-secondary";
    restore.type = "button";
    restore.textContent = "복구";
    restore.addEventListener("click", async () => {
      restore.disabled = true;
      try {
        await restoreHiddenPost(postKey);
        await refreshHiddenItems();
      } catch (error) {
        elements.hiddenStatus.textContent = `복구하지 못했습니다: ${error.message}`;
        restore.disabled = false;
      }
    });
    item.append(copy, restore);
    elements.hiddenList.append(item);
  }
}

function archiveSearchError(value) {
  const escaped = String(value || "").trim().replace(/[\\%_]/g, "\\$&");
  return new TextEncoder().encode(`%${escaped}%`).length > 50
    ? "검색어가 너무 깁니다. 한글 기준 16자 이내로 줄여 주세요." : "";
}

function readStateFromControls({ readExclusions = true } = {}) {
  if (!searchComposing) state.search = String(elements.searchInput.value || "").trim();
  state.subject = normalizeSubject(elements.subjectSelect.value);
  state.material = elements.aiMaterial?.value || "";
  state.minUpvotes = normalizeNonNegativeNumber(elements.upvotesInput.value, 0);
  state.minComments = normalizeNonNegativeNumber(elements.commentsInput.value, 0);
  state.sortBy = VALID_SORTS.has(elements.sortSelect.value)
    ? elements.sortSelect.value
    : defaultSortForTarget();

  const pageSize = normalizePositiveNumber(elements.pageSizeSelect.value, DEFAULT_STATE.pageSize);
  state.pageSize = VALID_PAGE_SIZES.has(pageSize) ? pageSize : DEFAULT_STATE.pageSize;
  if (readExclusions) readArchiveFilterFromControls();
  normalizeContentState();
}

function writeStateToControls() {
  syncAddedOrder();
  if (elements.periodFrom && !periodEditing) {
    elements.periodFrom.value = state.period?.from || "";
    elements.periodTo.value = state.period?.to || "";
    elements.periodError.textContent = "";
  }
  if (!searchComposing) elements.searchInput.value = state.search;
  setSubjectControlValue(state.subject);
  elements.upvotesInput.value = String(state.minUpvotes);
  elements.commentsInput.value = String(state.minComments);
  elements.sortSelect.value = state.sortBy;
  elements.pageSizeSelect.value = String(state.pageSize);
  renderArchiveFilterControls();
}

function updatePageMetadata() {
  const archive = findArchive(FALLBACK_ARCHIVES, state.target);
  const isFavorites = state.target === FAVORITES_TARGET;
  const title = archive ? `${ARCHIVE_HEADINGS[state.target]} | 오늘의 커뮤니티` : "오늘의 커뮤니티";
  const descriptionLead = archive
    ? ARCHIVE_MASTHEAD_DESCRIPTIONS[state.target]
    : isFavorites ? FAVORITES_ARCHIVE.description : LIST_ONLY_DESCRIPTION;
  const selection = archive ? ARCHIVE_SELECTIONS[state.target] : null;
  const description = selection ? `${descriptionLead} ${selection.description}` : descriptionLead;
  const shareTitle = title;
  const canonical = `${ORIGIN}${buildArchiveHref(state.target)}`;
  const currentUrl = new URL(window.location.href);
  const publicQuery = [...currentUrl.searchParams.keys()].every(key => TRACKING_QUERY_KEYS.has(key));
  const privateView = document.body?.dataset?.privateRequest === "true"
    || ["authenticated", "admin"].includes(state.feedbackSession?.authentication);
  const robots = !archive ? "noindex,nofollow"
    : !publicQuery || privateView || currentUrl.origin !== ORIGIN ? "noindex,follow" : "index,follow";
  document.title = title;
  document.querySelector('link[rel="canonical"]')?.setAttribute("href", canonical);
  for (const [selector, value] of [
    ['meta[name="description"]', description],
    ['meta[name="robots"]', robots],
    ['meta[property="og:title"]', shareTitle],
    ['meta[property="og:description"]', description],
    ['meta[property="og:url"]', canonical],
    ['meta[name="twitter:title"]', shareTitle],
    ['meta[name="twitter:description"]', description],
  ]) document.querySelector(selector)?.setAttribute("content", value);
}

function hydrateStateFromUrl() {
  const url = new URL(window.location.href);
  const params = url.searchParams;
  const pageSize = normalizePositiveNumber(params.get("page_size"), DEFAULT_STATE.pageSize);
  const minUpvotes = params.get("min_upvotes");
  state.target = archiveTargetFromUrl(url);
  const sortBy = params.get("sort") || defaultSortForTarget();
  state.search = String(params.get("q") || "").trim();
  state.subject = normalizeSubject(params.get("subject"));
  state.material = params.getAll("material").length === 1 ? params.get("material") : "";
  state.period = archivePeriod(params) || null;
  state.topicId = normalizePositiveNumber(params.get("topic"), 0);
  state.minUpvotes =
    minUpvotes === null
      ? DEFAULT_STATE.minUpvotes
      : normalizeNonNegativeNumber(minUpvotes, DEFAULT_STATE.minUpvotes);
  state.minComments = normalizeNonNegativeNumber(params.get("min_comments"), 0);
  state.sortBy = VALID_SORTS.has(sortBy) ? sortBy : defaultSortForTarget();
  state.page = normalizePositiveNumber(params.get("page"), 1);
  state.pageSize = VALID_PAGE_SIZES.has(pageSize) ? pageSize : DEFAULT_STATE.pageSize;
  state.cursor = String(params.get("cursor") || "").trim().slice(0, 8192);
  state.rankJump = params.get("jump") === "1" && !state.cursor;
  normalizeContentState();
  updatePageMetadata();
}

function syncStateToUrl({ replace = true } = {}) {
  const url = new URL(window.location.href);
  if (Object.hasOwn(ARCHIVE_PATHS, state.target)) {
    url.pathname = buildArchiveHref(state.target);
    url.searchParams.delete("target");
  }
  const values = {
    q: state.search || null,
    subject: state.subject || null,
    material: state.material || null,
    from: state.period?.from || null,
    to: state.period?.to || null,
    topic: state.topicId || null,
    min_upvotes:
      state.minUpvotes === DEFAULT_STATE.minUpvotes ? null : state.minUpvotes,
    min_comments: state.minComments || null,
    sort: state.sortBy === defaultSortForTarget() ? null : state.sortBy,
    page: state.page === 1 ? null : state.page,
    page_size: state.pageSize === DEFAULT_STATE.pageSize ? null : state.pageSize,
    cursor: state.cursor || null,
    jump: state.rankJump && state.page > QUICK_PAGE_COUNT && !state.cursor ? "1" : null,
  };

  for (const [key, value] of Object.entries(values)) {
    if (value === null) {
      url.searchParams.delete(key);
    } else {
      url.searchParams.set(key, String(value));
    }
  }

  const method = replace ? "replaceState" : "pushState";
  window.history[method](null, "", url);
  updatePageMetadata();
}

function renderLoadingState() {
  elements.runCount.hidden = true;
  applyContentKindMode();
  renderArchiveTabs();
  renderArchiveFilterControls();
  reserveBoardRows(state.pageSize);
  elements.board.setAttribute("aria-busy", "true");
  elements.resultCount.textContent = "목록을 불러오는 중입니다.";
  elements.rangeSummary.textContent = "표시 범위를 계산하는 중입니다.";
  elements.pagination.replaceChildren();
  elements.posts.replaceChildren();
  renderBoardState("게시글을 불러오는 중입니다.");
}

function reserveBoardRows(count) {
  elements.posts.style.setProperty("--reserved-row-count", String(Math.max(3, count)));
}

function getRunStatus(value) {
  const normalized = String(value || "").toLowerCase();
  if (["success", "completed", "complete"].includes(normalized)) {
    return { label: "성공", className: "status-success" };
  }
  if (["failed", "error"].includes(normalized)) {
    return { label: "실패", className: "status-failed" };
  }
  if (["blocked", "partial"].includes(normalized)) {
    return { label: normalized === "blocked" ? "차단" : "일부 완료", className: "status-warning" };
  }
  if (["running", "started", "in_progress"].includes(normalized)) {
    return { label: "실행 중", className: "status-neutral" };
  }
  return { label: value || "상태 미상", className: "status-neutral" };
}

function getRunTypeLabel(value) {
  const labels = {
    hot: "최신 글",
    hot_scan: "최신 글",
    finalizer: "최종 검사",
    backfill: "과거 백필",
    cycle: "수집 사이클",
    scan: "목록 검사",
  };
  return labels[String(value || "").toLowerCase()] || String(value || "수집 실행");
}

function getSafeHttpUrl(value) {
  try {
    const url = new URL(String(value || ""), window.location.href);
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function formatPostDate(value) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? postDateFormatter.format(date).replaceAll("-", ".") : "기록 없음";
}

function formatDateTime(value) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? dateTimeFormatter.format(date) : "기록 없음";
}

function findLatestSeenAt(posts) {
  if (!Array.isArray(posts) || posts.length === 0) {
    return "";
  }

  return posts.reduce((latest, post) => {
    const candidate = post.last_seen_at || post.created_at || "";
    return getDateTime(candidate) > getDateTime(latest) ? candidate : latest;
  }, "");
}

function getDateTime(value) {
  const timestamp = new Date(value).getTime();
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

function normalizeSubject(value) {
  const characters = Array.from(String(value || "").trim());
  return characters.length <= 100 ? characters.join("") : "";
}

function normalizeTarget(value) {
  const target = String(value || "").trim();
  return TARGET_PATTERN.test(target) ? target : "";
}

function normalizeNonNegativeNumber(value, fallback) {
  const number = Number.parseInt(value, 10);
  return Number.isNaN(number) || number < 0 ? fallback : number;
}

function normalizeSignedInteger(value, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : fallback;
}

function normalizePositiveNumber(value, fallback) {
  const number = Number.parseInt(value, 10);
  return Number.isNaN(number) || number < 1 ? fallback : number;
}

initialize();
