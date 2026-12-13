// Device-local reading state. Only opaque numeric IDs and listing boundaries
// are kept here. No titles, links, searches, account IDs or server writes.
const OPENED = "tc-reading-open-v1";
const FRONTS = "tc-reading-fronts-v1";
const COUNTS = "tc-reading-counts-v1";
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

// Net growth is a hint on other tabs, independent of which links were opened.
// Use the existing catalog revision so cached HTML cannot roll a visit back.
function validCount(row) {
  return [row?.active_post_count, row?.stats_version].every(n => Number.isSafeInteger(n) && n >= 0);
}

function readCounts(store) {
  const saved = get(store, COUNTS, {});
  const result = {};
  for (const key of boards) {
    const row = saved[key];
    if (validCount(row)) result[key] = { active_post_count: row.active_post_count, stats_version: row.stats_version };
  }
  return result;
}

function readFronts(store) {
  const entries = get(store, FRONTS, {});
  const result = {};
  for (const board of boards) {
    for (const key of [board, "all/" + board]) {
      const mark = entries?.[key];
      if (positiveId(mark?.id) && Number.isFinite(mark.at) && Number.isFinite(mark.floor)) {
        result[key] = { id: mark.id, at: mark.at, floor: mark.floor, verified: mark.verified === true };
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
  let counts = enabled ? readCounts(store) : {};
  let opened = enabled ? readOpened(store) : new Set();
  // Keep the baseline immutable for the entire visit, including SPA tab
  // changes, pagination and re-renders after a favorite or summary action.
  let baseline = enabled ? readFronts(store) : {};
  let front = { ...baseline };
  // Keep this hint only during the visit. It needs no additional local
  // records or network request, and never implies an exact unread count.
  const outside = new Map();
  return {
    grew(row) {
      const key = row?.archive_key;
      const prior = enabled && boards.has(key) && counts[key];
      return Boolean(prior && validCount(row) && row.stats_version > prior.stats_version &&
        row.active_post_count > prior.active_post_count);
    },
    moreArrivals(row) {
      const key = row?.archive_key;
      return Boolean(enabled && validCount(row) && outside.get(key)?.version === row.stats_version &&
        counts[key]?.stats_version === row.stats_version);
    },
    observe(target, posts, catalog, order = "created_at", heads) {
      if (!enabled) return;
      const row = boards.has(target) && Array.isArray(catalog) && catalog.find(item => item?.archive_key === target);
      if (validCount(row)) {
        const saved = readCounts(store);
        const version = Math.max(saved[target]?.stats_version ?? -1, counts[target]?.stats_version ?? -1);
        if (row.stats_version >= version && target !== "ai-practice") {
          const hint = outside.get(target);
          const previous = counts[target];
          const anchor = hint?.version === version ? hint :
            previous?.stats_version === version && front[target] && row.stats_version > version
              ? { id: front[target].id, count: previous.active_post_count } : null;
          if (order === "created_at" && anchor && posts.length) {
            // Count a link even if it is already open. Otherwise opening a
            // visible post would itself suggest that another one was missed.
            const visible = new Set(posts.filter(p => boardKey(target, p) && p.post_id > anchor.id)
              .map(p => p.post_id));
            if (row.active_post_count - anchor.count > visible.size) {
              outside.set(target, { ...anchor, version: row.stats_version });
            } else outside.delete(target);
          } else outside.delete(target);
        }
        if (row.stats_version > version) {
          saved[target] = { active_post_count: row.active_post_count, stats_version: row.stats_version };
          counts = saved;
          set(store, COUNTS, saved);
        }
      }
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
      // Only boards visible on this page can advance. Verified IDs also
      // account for older publications inserted below the visible window.
      if (order === "created_at" && Array.isArray(heads)) {
        for (const head of heads) {
          if (!head) continue;
          const mark = seen[boardKey(target, head)];
          if (mark && head.post_id >= mark.id) {
            mark.id = head.post_id;
            mark.verified = true;
          }
        }
      }
      // Don't let older cached HTML or a different browser tab move a
      // frontier back. Only a newly observed head advances it.
      const saved = readFronts(store);
      let changed = false;
      for (const [key, mark] of Object.entries(seen)) {
        const previous = front[key];
        if (!Number.isFinite(mark.floor)) mark.floor = 0;
        if ([previous, saved[key]].some(old => old && (old.id > mark.id ||
            (old.id === mark.id && (old.verified || !mark.verified))))) continue;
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
      if (prior.verified) return "new";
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
      if (key === null || key === OFF || key === COUNTS) {
        counts = enabled ? readCounts(store) : {};
        for (const [board, hint] of outside) {
          if (key === OFF || counts[board]?.stats_version !== hint.version) outside.delete(board);
        }
      }
      // A restored browser tab is the same visit. Keep its original marker
      // unless the visitor cleared or disabled history while away.
      if (key === OFF || ((key === FRONTS || key === null) && (!enabled || !get(store, FRONTS, null)))) {
        outside.clear();
        baseline = enabled ? readFronts(store) : {};
        front = { ...baseline };
      }
      return key === null || key === OPENED || key === OFF || key === FRONTS || key === COUNTS;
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
    store.removeItem(COUNTS);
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
