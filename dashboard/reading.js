// Device-local reading state. Only opaque numeric IDs and listing boundaries
// are kept here. No titles, links, searches, account IDs or server writes.
const OPENED = "tc-reading-open-v1";
const FRONTS = "tc-reading-fronts-v1";
const OFF = "tc-reading-off-v1";
const INTRO = "tc-intro-v1";
const MAX_OPENED = 1200;
const boards = new Set(["dcinside-singularity", "dcinside-agent-stack", "fmkorea-munich", "game-news", "ai-practice"]);
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const time = value => Date.parse(value) || 0;

export function browserStore() {
  try { return window.localStorage; } catch { return null; }
}

function get(store, key, fallback) {
  try { return JSON.parse(store?.getItem(key) || "null") ?? fallback; } catch { return fallback; }
}

function set(store, key, value) {
  try { store?.setItem(key, JSON.stringify(value)); } catch { /* In-memory state still works. */ }
}

function readOpened(store) {
  const list = get(store, OPENED, []);
  return new Set(Array.isArray(list) ? list.filter(positiveId).slice(-MAX_OPENED) : []);
}

function readFronts(store) {
  const entries = get(store, FRONTS, {});
  const result = {};
  for (const board of boards) {
    for (const key of [board, "all/" + board]) {
      const mark = entries?.[key];
      if (positiveId(mark?.id) && Number.isFinite(mark.at) && Number.isFinite(mark.floor)) {
        result[key] = { id: mark.id, at: mark.at, floor: mark.floor };
      }
    }
  }
  return result;
}

function boardKey(target, post) {
  if (!boards.has(post.archive_key) || !positiveId(post.post_id)) return "";
  if (target === "all") return "all/" + post.archive_key;
  return target === post.archive_key ? target : "";
}

function addedAt(post) {
  return time(post.first_published_at || post.first_seen_at);
}

function rankedAt(target, post) {
  return time(target === "ai-practice" ? post.first_published_at : post.created_at);
}

export function readingHistory(store) {
  let enabled = get(store, OFF, false) !== true;
  let opened = enabled ? readOpened(store) : new Set();
  // Keep the baseline immutable for the entire visit, including SPA tab
  // changes, pagination and re-renders after a favorite or summary action.
  let baseline = enabled ? readFronts(store) : {};
  let front = { ...baseline };
  return {
    observe(target, posts) {
      if (!enabled) return;
      const seen = {};
      for (const post of posts) {
        const key = boardKey(target, post);
        if (!key) continue;
        const mark = seen[key] ??= { id: 0, at: 0, floor: Infinity };
        mark.id = Math.max(mark.id, post.post_id);
        mark.at = Math.max(mark.at, addedAt(post));
        const date = rankedAt(target, post);
        if (date) mark.floor = Math.min(mark.floor, date);
      }
      // Don't let older cached HTML or a different browser tab move a
      // frontier back. Only a newly observed head advances it.
      const saved = readFronts(store);
      let changed = false;
      for (const [key, mark] of Object.entries(seen)) {
        const previous = front[key];
        if (!Number.isFinite(mark.floor)) mark.floor = 0;
        if (previous && previous.id >= mark.id) continue;
        if (saved[key] && saved[key].id >= mark.id) continue;
        if (!Object.hasOwn(baseline, key)) baseline[key] = mark;
        front[key] = mark;
        saved[key] = mark;
        changed = true;
      }
      if (changed) set(store, FRONTS, saved);
    },
    status(target, post) {
      if (!enabled || !positiveId(post.post_id)) return "";
      if (opened.has(post.post_id)) return "opened";
      const prior = baseline[boardKey(target, post)];
      if (!prior || post.post_id <= prior.id) return "";
      // Posts inserted between two previously visible titles can carry
      // old source timestamps. Older pages alone must not become new.
      const inside = prior.floor && rankedAt(target, post) >= prior.floor;
      return inside || (addedAt(post) > 0 && addedAt(post) >= prior.at) ? "new" : "";
    },
    open(id) {
      if (!enabled || !positiveId(id)) return;
      const merged = new Set([...opened, ...readOpened(store)]);
      merged.delete(id);
      merged.add(id);
      opened = new Set([...merged].slice(-MAX_OPENED));
      set(store, OPENED, [...opened]);
    },
    sync(key) {
      if (key === null || key === OFF || key === OPENED) {
        enabled = get(store, OFF, false) !== true;
        opened = enabled ? readOpened(store) : new Set();
      }
      if (key === null || key === OFF || (key === FRONTS && !get(store, key, null))) {
        baseline = enabled ? readFronts(store) : {};
        front = { ...baseline };
      }
      return key === null || key === OPENED || key === OFF || key === FRONTS;
    },
  };
}

export function introPreference(store, expanded) {
  if (typeof expanded === "boolean") set(store, INTRO, expanded);
  return get(store, INTRO, false) === true;
}

export function bindReadingPreferences(root, store) {
  const toggle = root.querySelector("#reading-enabled");
  const clear = root.querySelector("#reading-clear");
  const message = root.querySelector("#reading-status");
  if (!toggle || !clear || !message) return;
  if (!store) {
    message.textContent = "이 브라우저에서는 방문·열람 기록을 저장할 수 없습니다.";
    return;
  }
  toggle.checked = get(store, OFF, false) !== true;
  toggle.disabled = false;
  clear.disabled = false;
  function forget() {
    store.removeItem(OPENED);
    store.removeItem(FRONTS);
  }
  clear.addEventListener("click", () => {
    try {
      forget();
      message.textContent = "이 브라우저의 방문·열람 기록을 지웠습니다.";
    } catch { message.textContent = "브라우저의 사이트 데이터 설정에서 기록을 지워 주세요."; }
  });
  toggle.addEventListener("change", () => {
    try {
      store.setItem(OFF, JSON.stringify(!toggle.checked));
      if (!toggle.checked) forget();
      message.textContent = toggle.checked ? "다음 방문부터 기록합니다." : "저장을 끄고 기존 기록을 지웠습니다.";
    } catch {
      toggle.checked = get(store, OFF, false) !== true;
      message.textContent = "브라우저의 저장소 설정을 확인해 주세요.";
    }
  });
}

if (typeof document !== "undefined" && document.querySelector("#reading-enabled")?.id === "reading-enabled") {
  bindReadingPreferences(document, browserStore());
}
