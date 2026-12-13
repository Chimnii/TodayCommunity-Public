import { rankStateSql, readRankedPage } from "../_archive-rank.js";
import { archivePeriod, koreanArchiveDate } from "../../dashboard/archive-routes.js";

const DEFAULT_TARGET = "dcinside-singularity";
const ALL_TARGET = "all";
const AI_PRACTICE_TARGET = "ai-practice";
const AI_ORDERING_VERSION = "ai-first-published-v1";
const ALL_ARCHIVE = Object.freeze({
  archive_key: ALL_TARGET,
  display_name: "모두",
  description: "모든 공개 아카이브의 글",
  content_kind: "mixed",
  display_order: 100,
  updated_at: "",
});
const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = 30;
const MAX_PAGE_SIZE = 100;
const MAX_SEARCH_LENGTH = 100;
const MAX_LIKE_PATTERN_BYTES = 50;
const MAX_SUBJECT_LENGTH = 100;
const MAX_SUBJECT_OPTIONS = 100;
const MAX_ARCHIVE_FILTER_KEYS = 50;
const MAX_TOPIC_ITEMS = 6;
const MAX_CURSOR_LENGTH = 8192;
const QUICK_PAGE_COUNT = 5;
const MAX_SCAN_ROWS = 512;
const TARGET_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TOPIC_TREND_STATES = new Set(["new", "rising", "active"]);

const SORT_COLUMNS = {
  added: "id",
  created_at: "created_at",
  first_published_at: "first_published_at",
  upvotes: "upvotes",
  comments: "comments",
};

function isDateSort(sort) {
  return sort === "created_at" || sort === "first_published_at";
}

function jsonResponse(body, status = 200, cacheable = true) {
  const cacheControl =
    status >= 400 || !cacheable
      ? "no-store"
      : "public, max-age=15, s-maxage=120";
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=UTF-8",
      "cache-control": cacheControl,
      "x-content-type-options": "nosniff",
    },
  });
}

// Ranked jumps must check the live public catalog and directory on every visit.
// A revision covers membership changes, not edits within a cell. Keep the
// shared copy short-lived even when neither stats nor counts change.
const JUMP_TTL_SECONDS = 30;

function jumpCacheKey(pageKey, revision, rows) {
  const url = new URL(pageKey.url);
  url.searchParams.set("format", url.searchParams.get("format") === "list-v1" ? "ranked-list-v1" : "ranked-v1");
  url.searchParams.set("revision", String(revision));
  url.searchParams.set("catalog", JSON.stringify(rows.map(row => [
    row.archive_key, row.content_kind, row.updated_at, row.stats_version, row.active_post_count,
  ])));
  return new Request(url);
}

async function matchPublicCache(cache, key) {
  try { return await cache.match(key); }
  catch { return null; }
}

async function storePublicCache(cache, key, response, context) {
  const write = (async () => {
    try { await cache.put(key, response); }
    catch { /* An optional cache write must not fail a successful DB response. */ }
  })();
  if (typeof context.waitUntil === "function") context.waitUntil(write);
  else await write;
}

function rankUnavailable() {
  return jsonResponse({
    error: "지금은 페이지 번호로 바로 이동할 수 없습니다. 처음 페이지에서 계속 탐색해 주세요.",
    code: "rank_jump_unavailable",
  }, 409);
}

function normalizePositiveInteger(rawValue, fallback, max = Number.MAX_SAFE_INTEGER) {
  const value = (rawValue ?? "").trim();
  if (!/^\d+$/.test(value)) {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return fallback;
  }

  return Math.min(parsed, max);
}

function normalizeMinimum(rawValue) {
  const value = (rawValue ?? "").trim();
  if (!/^\d+$/.test(value)) {
    return 0;
  }

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : 0;
}

function normalizeSearch(rawValue) {
  const value = (rawValue ?? "").trim();
  return Array.from(value).length <= MAX_SEARCH_LENGTH &&
    new TextEncoder().encode(`%${escapeLike(value)}%`).length <= MAX_LIKE_PATTERN_BYTES
    ? value : null;
}

function normalizeSubject(rawValue) {
  const characters = Array.from((rawValue ?? "").trim());
  return characters.length <= MAX_SUBJECT_LENGTH ? characters.join("") : null;
}

function normalizeTopicId(rawValue) {
  if (rawValue === null || rawValue === undefined || rawValue === "") {
    return 0;
  }
  const value = String(rawValue).trim();
  if (!/^\d+$/.test(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function normalizeExcludedArchives(searchParams) {
  const rawKeys = searchParams.getAll("exclude_archive");
  if (rawKeys.length > MAX_ARCHIVE_FILTER_KEYS) {
    return null;
  }
  const keys = [];
  const seen = new Set();
  for (const rawKey of rawKeys) {
    const key = String(rawKey || "").trim();
    if (key === ALL_TARGET || !TARGET_PATTERN.test(key)) {
      return null;
    }
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function normalizeCount(value) {
  const count = Number(value ?? 0);
  return Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
}

function normalizeSubjectOptions(rawValue) {
  let values;

  try {
    values = Array.isArray(rawValue) ? rawValue : JSON.parse(rawValue || "[]");
  } catch {
    return [];
  }

  if (!Array.isArray(values)) {
    return [];
  }

  const subjects = new Set();
  for (const rawSubject of values) {
    if (typeof rawSubject !== "string") {
      continue;
    }

    const subject = rawSubject.trim();
    if (!subject || Array.from(subject).length > MAX_SUBJECT_LENGTH) {
      continue;
    }
    subjects.add(subject);
  }

  return [...subjects]
    .sort((left, right) => left.localeCompare(right, "ko-KR"))
    .slice(0, MAX_SUBJECT_OPTIONS);
}

function buildCandidateFilter(query, minUpvotes, minComments, subject, topicId, material) {
  const clauses = [];
  const bindings = [];

  if (minUpvotes > 0) {
    clauses.push("upvotes >= ?");
    bindings.push(minUpvotes);
  }

  if (minComments > 0) {
    clauses.push("comments >= ?");
    bindings.push(minComments);
  }

  if (subject) {
    clauses.push("subject = ?");
    bindings.push(subject);
  }

  if (material === "no-issues") {
    clauses.push("post_url NOT GLOB 'https://github.com/*/*/issues/[0-9]*'");
  } else if (material) {
    clauses.push("content_kind = ?");
    bindings.push(material);
  }

  if (query) {
    clauses.push("(title LIKE ? ESCAPE '\\' OR original_title LIKE ? ESCAPE '\\')");
    bindings.push(`%${escapeLike(query)}%`, `%${escapeLike(query)}%`);
  }

  if (topicId > 0) {
    clauses.push(`
      EXISTS (
        SELECT 1
        FROM community_topics AS selected_topic
        WHERE selected_topic.id = ?
          AND selected_topic.archive_key = posts.archive_key
          AND (
            EXISTS (
              SELECT 1 FROM community_post_topic_analyses AS analysis
              WHERE analysis.post_id = posts.id AND analysis.archive_key = posts.archive_key
                AND selected_topic.id IN (analysis.topic_1, analysis.topic_2, analysis.topic_3)
            ) OR EXISTS (
              SELECT 1 FROM community_post_topics AS selected_post_topic
              WHERE selected_post_topic.post_id = posts.id AND selected_post_topic.topic_id = selected_topic.id
            )
          )
      )
    `);
    bindings.push(topicId);
  }

  return {
    sql: clauses.join("\n          AND ") || "1",
    bindings,
  };
}

function buildOrderClause(sort, direction = "next", id = "id") {
  const primaryColumn = SORT_COLUMNS[sort] ?? SORT_COLUMNS.created_at;
  const order = direction === "previous" ? "ASC" : "DESC";
  if (sort === "added") return `${id} ${order}`;
  if (isDateSort(primaryColumn)) {
    return `${primaryColumn} ${order}, ${id} ${order}`;
  }
  return `${primaryColumn} ${order}, created_at ${order}, ${id} ${order}`;
}

function buildCacheKey(
  url,
  {
    target,
    pageSize,
    requestedPage,
    query,
    minUpvotes,
    minComments,
    subject,
    topicId,
    material,
    period,
    sort,
    excludedArchives,
    cursor,
    seek,
  }
) {
  const cacheUrl = new URL(url.pathname, url.origin);
  const normalized = {
    format: url.searchParams.get("view") === "list" ? "list-v1" : "quick-pages-v5",
    ...(target === AI_PRACTICE_TARGET ? { ordering: AI_ORDERING_VERSION } : {}),
    target,
    page: String(requestedPage),
    page_size: String(pageSize),
    q: query,
    min_upvotes: String(minUpvotes),
    min_comments: String(minComments),
    subject,
    material,
    from: period?.from,
    to: period?.to,
    topic: topicId ? String(topicId) : "",
    sort,
    cursor,
    seek: seek ? String(seek) : "",
  };

  for (const [name, value] of Object.entries(normalized)) {
    if (value) {
      cacheUrl.searchParams.set(name, value);
    }
  }
  for (const archiveKey of [...excludedArchives].sort()) {
    cacheUrl.searchParams.append("exclude_archive", archiveKey);
  }
  return new Request(cacheUrl.toString(), { method: "GET" });
}

function hasPostFilters({ query, minUpvotes, minComments, subject, topicId, material }) {
  return Boolean(query || minUpvotes > 0 || minComments > 0 || subject || topicId > 0 || material);
}

function selectStatsRows(rows, target, excludedArchives) {
  const excluded = new Set(excludedArchives);
  if (target === ALL_TARGET) {
    return rows.filter((row) => !excluded.has(String(row.archive_key || "")));
  }
  return rows.filter((row) => row.archive_key === target);
}

function summarizeStats(rows) {
  let totalPosts = 0;
  let latestSeenAt = "";
  const versions = [];
  const subjectValues = [];

  for (const row of rows) {
    totalPosts += normalizeCount(row.active_post_count);
    const latest = String(row.latest_seen_at || "");
    if (latest > latestSeenAt) {
      latestSeenAt = latest;
    }
    versions.push(`${row.archive_key}:${normalizeCount(row.stats_version)}`);
    subjectValues.push(...normalizeSubjectOptions(row.subject_options_json));
  }

  return {
    totalPosts,
    latestSeenAt,
    statsVersion: versions.sort().join(",") || "empty:0",
    subjectOptions: normalizeSubjectOptions(subjectValues),
  };
}

function cursorFilterSignature({
  target,
  pageSize,
  query,
  minUpvotes,
  minComments,
  subject,
  topicId,
  material,
  period,
  sort,
  excludedArchives,
}) {
  return JSON.stringify({
    target,
    ...(target === AI_PRACTICE_TARGET ? { ordering: AI_ORDERING_VERSION } : {}),
    pageSize,
    query,
    minUpvotes,
    minComments,
    subject,
    topicId,
    ...(material ? { material } : {}),
    ...(period ? { from: period.from, to: period.to } : {}),
    sort,
    excludedArchives: [...excludedArchives].sort(),
  });
}

function encodeCursor(payload) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function decodeCursor(rawValue, expectedSignature, sort) {
  const raw = String(rawValue || "").trim();
  if (!raw) {
    return null;
  }
  if (raw.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    return false;
  }

  try {
    const padded = raw.replace(/-/g, "+").replace(/_/g, "/")
      .padEnd(Math.ceil(raw.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    const expectedKeyLength = sort === "added" ? 1 : isDateSort(sort) ? 2 : 3;
    if (
      payload?.version !== 1 ||
      !["next", "previous"].includes(payload.direction) ||
      payload.signature !== expectedSignature ||
      payload.sort !== sort ||
      !Number.isSafeInteger(payload.page) ||
      payload.page < 1 ||
      !Array.isArray(payload.key) ||
      payload.key.length !== expectedKeyLength ||
      (payload.inclusive !== undefined && typeof payload.inclusive !== "boolean")
    ) {
      return false;
    }

    const id = Number(payload.key.at(-1));
    if (sort === "added") {
      if (!Number.isSafeInteger(id) || id < 1 || id !== payload.key[0]) return false;
      return { direction: payload.direction, page: payload.page, key: [id], inclusive: payload.inclusive === true };
    }
    const createdAt = String(payload.key.at(-2) || "");
    const metric = isDateSort(sort) ? null : Number(payload.key[0]);
    if (
      !Number.isSafeInteger(id) ||
      id < 1 ||
      !createdAt ||
      createdAt.length > 40 ||
      (!isDateSort(sort) && !Number.isSafeInteger(metric))
    ) {
      return false;
    }
    return {
      direction: payload.direction,
      page: payload.page,
      key: isDateSort(sort) ? [createdAt, id] : [metric, createdAt, id],
      inclusive: payload.inclusive === true,
    };
  } catch {
    return false;
  }
}

function buildCursorBoundary(sort, cursor, period) {
  if (period) {
    const clauses = [];
    const bindings = [];
    const column = SORT_COLUMNS[sort];
    // A validated cursor already enforces one side. Two lower or upper
    // bounds on the same index can make SQLite rescan prior pages.
    if (period.start && cursor?.direction !== "previous") {
      clauses.push(`posts.${column} >= ?`);
      bindings.push(period.start);
    }
    if (period.end && cursor?.direction !== "next") {
      clauses.push(`posts.${column} < ?`);
      bindings.push(period.end);
    }
    if (cursor) {
      const tuple = buildCursorBoundary(sort, cursor);
      clauses.push(tuple.sql);
      bindings.push(...tuple.bindings);
    }
    return { sql: clauses.join(" AND "), bindings };
  }
  if (!cursor) {
    return { sql: "", bindings: [] };
  }
  const operator = (cursor.direction === "previous" ? ">" : "<") + (cursor.inclusive ? "=" : "");
  if (isDateSort(sort)) {
    const [createdAt, id] = cursor.key;
    return {
      sql: `(posts.${SORT_COLUMNS[sort]}, posts.id) ${operator} (?, ?)`,
      bindings: [createdAt, id],
    };
  }

  const [metric, createdAt, id] = cursor.key;
  const column = SORT_COLUMNS[sort];
  return {
    sql: `(
      posts.${column}, posts.created_at, posts.id
    ) ${operator} (?, ?, ?)`,
    bindings: [metric, createdAt, id],
  };
}

function cursorKeyForRow(row, sort) {
  const id = Number(row.cursor_id);
  if (sort === "added") return [id];
  const createdAt = String(row.created_at || "");
  return isDateSort(sort)
    ? [String(row[SORT_COLUMNS[sort]] || ""), id]
    : [Number(row[SORT_COLUMNS[sort]]), createdAt, id];
}

function makeCursor(direction, page, row, sort, signature, inclusive = false) {
  return encodeCursor({
    version: 1,
    direction,
    page,
    sort,
    signature,
    key: cursorKeyForRow(row, sort),
    ...(inclusive ? { inclusive: true } : {}),
  });
}

// SQLite merges sorted ID groups, with at most 256 IDs per partial sort.
// Only live, public rows in the requested archive can become boundaries.
// Do not expose a stored ID list or a client's local reading history.
function addedWindow(archives, at, direction, limit, selection, probe = false) {
  const bindings = [];
  const asc = direction === "previous";
  const order = asc ? "ASC" : "DESC";
  const op = asc ? ">" : "<";
  if (!archives.length) return { sql: `SELECT ${selection} FROM posts WHERE 0`, bindings };
  // Bound the rowid seek even if a formerly busy board goes quiet.
  if (probe) {
    const edge = at ? "?" : `(SELECT ${asc ? "MIN" : "MAX"}(id) FROM posts)`;
    if (at) bindings.push(at.key[0], at.key[0]);
    bindings.push(...archives);
    return { bindings, sql: `SELECT ${selection} FROM posts NOT INDEXED
      WHERE id ${asc ? "<" : ">"} ${edge} ${asc ? "+" : "-"} 1024
        ${at ? `AND id ${op}${at.inclusive ? "=" : ""} ?` : ""}
        AND status='active' AND archive_key IN (
          SELECT archive_key FROM archives WHERE is_public=1 AND archive_key IN (${archives.map(() => "?").join(",")})
        ) ORDER BY id ${order} LIMIT ${limit}` };
  }
  const branches = archives.map(key => {
    bindings.push(key);
    if (at) bindings.push(Math.floor(at.key[0] / 256), at.key[0]);
    bindings.push(key);
    return `SELECT b.bucket AS part, posts.id AS lookup_id
      FROM archive_arrival_groups b CROSS JOIN json_each(b.ids) j
      CROSS JOIN posts ON posts.id=j.value
      WHERE b.archive_key=? AND posts.status='active' AND posts.archive_key=b.archive_key
        AND b.bucket=posts.id/256 AND j.key=CAST(posts.id%256 AS TEXT)
        ${at ? `AND b.bucket ${op}= ? AND posts.id ${op}${at.inclusive ? "=" : ""} ?` : ""}
        AND EXISTS(SELECT 1 FROM archives WHERE archive_key=? AND is_public=1)`;
  });
  return { bindings, sql: `SELECT ${selection} FROM posts WHERE posts.id IN (
    SELECT lookup_id FROM (${branches.join(" UNION ALL ")}
      ORDER BY part ${order},lookup_id ${order} LIMIT ${limit})
    ) ORDER BY posts.id ${order} LIMIT ${limit}` };
}

// A late addition can be outside the first page even on the day it arrives.
// Unpack at most one 256-ID directory per board inside the Worker. The
// directory also indexes hidden posts and must never reach the response.
function arrivalHead(row) {
  if (!row.reading_bucket) return null;
  try {
    const [bucket, slots] = JSON.parse(row.reading_bucket);
    if (!Number.isSafeInteger(bucket) || bucket < 0 || !slots || typeof slots !== "object" || Array.isArray(slots)) return null;
    let id = 0;
    for (const [slot, value] of Object.entries(slots)) {
      if (!Number.isSafeInteger(value) || value <= 0 || Math.floor(value / 256) !== bucket ||
          String(value % 256) !== slot) return null;
      id = Math.max(id, value);
    }
    return id || null;
  } catch {
    return null;
  }
}

function scanWindow(rows, through, sort) {
  // Stop at the actual cursor boundary. Lookahead rows and earlier windows
  // visited during a quick jump do not belong to this page.
  const count = through ? rows.indexOf(through) + 1 : 0;
  if (!count || !isDateSort(sort)) return { count };
  const column = SORT_COLUMNS[sort];
  const first = koreanArchiveDate(Date.parse(rows[0][column]));
  const last = koreanArchiveDate(Date.parse(through[column]));
  if (!first || !last) return { count };
  return { count, from: first < last ? first : last, to: first < last ? last : first };
}

// A quick number denotes the same bounded windows as following Next. When
// a page fills early, retain the unused suffix for the next window. Fetch
// only its missing tail, from the last key actually read. This also works
// when a window has no matches or exactly pageSize matches.
async function seekFiltered({ rows, limit, statement, sort, page, pageSize, signature, seek, direction }) {
  let exhausted = rows.length < limit;
  const starts = {};
  let boundary;
  for (;;) {
    let matches = rows.filter(row => Number(row.matches_filter ?? 1) === 1);
    if (!exhausted && rows.length < MAX_SCAN_ROWS && matches.length <= pageSize) {
      const need = MAX_SCAN_ROWS - rows.length;
      const after = { direction, key: cursorKeyForRow(rows.at(-1), sort) };
      const more = (await statement(after, need).all()).results;
      exhausted = more.length < need;
      rows = rows.concat(more);
      matches = rows.filter(row => Number(row.matches_filter ?? 1) === 1);
    }
    if (page >= seek || (matches.length <= pageSize && rows.length < MAX_SCAN_ROWS)) break;
    const used = matches.length > pageSize ? rows.indexOf(matches[pageSize - 1]) + 1 : rows.length;
    boundary = rows[used - 1];
    starts[++page] = makeCursor("next", page, boundary, sort, signature);
    rows = rows.slice(used);
    if (!rows.length) {
      const after = { direction, key: cursorKeyForRow(boundary, sort) };
      rows = (await statement(after, MAX_SCAN_ROWS).all()).results;
      exhausted = rows.length < MAX_SCAN_ROWS;
    }
  }
  return { rows, page, starts, boundary };
}

function parseJsonArray(value) {
  try {
    const parsed = Array.isArray(value) ? value : JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function publicTopicTrends(snapshot, itemRows) {
  if (!snapshot) {
    return null;
  }
  const topics = [];
  for (const row of itemRows ?? []) {
    const topicId = Number(row.topic_id);
    const label = String(row.label ?? "").trim();
    if (!Number.isSafeInteger(topicId) || topicId < 1 || !label) {
      continue;
    }
    const trendState = TOPIC_TREND_STATES.has(row.trend_state)
      ? row.trend_state
      : "active";
    const hotnessScore = Number(row.hotness_score ?? 0);
    const representativePosts = parseJsonArray(row.representative_posts_json)
      .filter((post) => post && typeof post === "object")
      .slice(0, 2)
      .map((post) => ({
        ...(Number.isSafeInteger(post.post_id) && post.post_id > 0 ? { post_id: post.post_id } : {}),
        external_post_id: String(post.external_post_id ?? ""),
        title: String(post.title ?? ""),
        post_url: String(post.post_url ?? ""),
        created_at: String(post.created_at ?? ""),
      }));
    topics.push({
      topic_id: topicId,
      label,
      post_count: normalizeCount(row.post_count),
      previous_post_count: normalizeCount(row.previous_post_count),
      hotness_score: Number.isFinite(hotnessScore) && hotnessScore >= 0
        ? hotnessScore
        : 0,
      trend_state: trendState,
      representative_posts: representativePosts,
    });
  }
  return {
    window_hours: normalizeCount(snapshot.window_hours),
    window_start: snapshot.window_start ?? "",
    window_end: snapshot.window_end ?? "",
    generated_at: snapshot.generated_at ?? "",
    summary: snapshot.summary_text ?? "",
    eligible_post_count: normalizeCount(snapshot.eligible_post_count),
    analyzed_post_count: normalizeCount(snapshot.analyzed_post_count),
    topics: topics.slice(0, MAX_TOPIC_ITEMS),
  };
}

function publicLatestTopicTrends(row) {
  if (!row) {
    return null;
  }
  let payload;
  try {
    payload = JSON.parse(String(row.payload_json ?? ""));
  } catch {
    throw new Error("Latest topic snapshot payload is invalid JSON.");
  }
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    payload.version !== 1 ||
    !Array.isArray(payload.topics)
  ) {
    throw new Error("Latest topic snapshot payload has an unsupported shape.");
  }
  return publicTopicTrends(
    {
      window_hours: payload.window_hours,
      window_start: payload.window_start,
      window_end: payload.window_end,
      generated_at: payload.generated_at,
      summary_text: payload.summary,
      eligible_post_count: payload.eligible_post_count,
      analyzed_post_count: payload.analyzed_post_count,
    },
    payload.topics.map((topic) => ({
      ...topic,
      representative_posts_json: topic?.representative_posts,
    }))
  );
}

async function loadLegacyTopicTrends(db, archiveKey) {
  const [snapshotResult, itemsResult] = await db.batch([
    db
      .prepare(
        `
        SELECT window_start, window_end, window_hours, generated_at,
               summary_text, eligible_post_count, analyzed_post_count
        FROM community_topic_snapshots
        WHERE archive_key = ?
        ORDER BY generated_at DESC, id DESC
        LIMIT 1
        `
      )
      .bind(archiveKey),
    db
      .prepare(
        `
        SELECT item.topic_id, topic.label, item.topic_rank, item.post_count,
               item.previous_post_count, item.hotness_score, item.trend_state,
               COALESCE(
                 (
                   SELECT json_group_array(
                     json_object(
                       'post_id', representative.post_id, 'external_post_id', representative.external_post_id,
                       'title', representative.title,
                       'post_url', representative.post_url,
                       'created_at', representative.created_at
                     )
                   )
                   FROM (
                     SELECT post.id AS post_id, post.external_post_id, post.title, post.post_url,
                            post.created_at
                     FROM community_topic_snapshot_representatives AS link
                     INNER JOIN posts AS post ON post.id = link.post_id
                     WHERE link.snapshot_id = item.snapshot_id
                       AND link.topic_id = item.topic_id
                       AND post.archive_key = topic.archive_key
                       AND post.status = 'active'
                     ORDER BY link.representative_rank ASC
                     LIMIT 2
                   ) AS representative
                 ),
                 '[]'
               ) AS representative_posts_json
        FROM community_topic_snapshot_items AS item
        INNER JOIN community_topics AS topic ON topic.id = item.topic_id
        WHERE item.snapshot_id = (
          SELECT id
          FROM community_topic_snapshots
          WHERE archive_key = ?
          ORDER BY generated_at DESC, id DESC
          LIMIT 1
        )
        ORDER BY item.topic_rank ASC
        LIMIT ${MAX_TOPIC_ITEMS}
        `
      )
      .bind(archiveKey),
  ]);
  return publicTopicTrends(
    firstResult(snapshotResult),
    itemsResult?.results ?? []
  );
}

function publicArchive(row) {
  if (!row) {
    return null;
  }

  return {
    archive_key: row.archive_key,
    display_name: row.display_name,
    description: row.description ?? "",
    content_kind: ["article", "mixed"].includes(row.content_kind)
      ? row.content_kind
      : "community",
    display_order: Number(row.display_order ?? 0),
    updated_at: row.updated_at ?? "",
  };
}

function recentRunsStatement(db, target) {
  // If all ten newest runs are public, no older run can qualify.
  // Otherwise retain the bounded per-source lookup for sparse visibility.
  return target === ALL_TARGET
    ? db.prepare(`
        WITH newest AS MATERIALIZED (
          SELECT id, source_key FROM crawl_runs ORDER BY id DESC LIMIT 10
        ), visible AS MATERIALIZED (
          SELECT newest.id FROM newest
          CROSS JOIN sources ON sources.source_key = newest.source_key
          CROSS JOIN archives ON archives.archive_key = sources.archive_key
          WHERE archives.is_public = 1
        ), complete AS MATERIALIZED (
          SELECT EXISTS (SELECT 1 FROM visible LIMIT 1 OFFSET 9) AS ok
        ), recent_ids AS (
          SELECT id FROM visible WHERE (SELECT ok FROM complete)
          UNION ALL
          SELECT CAST(ids.value AS INTEGER) AS id FROM sources
          JOIN archives ON archives.archive_key = sources.archive_key AND archives.is_public = 1
          CROSS JOIN json_each((
            SELECT json_group_array(id) FROM (
              SELECT id FROM crawl_runs INDEXED BY idx_crawl_runs_source_id
              WHERE source_key = sources.source_key ORDER BY id DESC LIMIT 10
            )
          )) AS ids
          WHERE NOT (SELECT ok FROM complete)
          ORDER BY id DESC LIMIT 10
        )
        SELECT runs.source_key, sources.site_name, sources.board_name,
               runs.run_type, runs.status, runs.scanned_pages, runs.scanned_posts, runs.matched_posts,
               runs.started_at, runs.finished_at,
               CASE WHEN runs.status IN ('failed', 'blocked')
                         AND TRIM(COALESCE(runs.error_message, '')) <> ''
                    THEN 1 ELSE 0 END AS had_error
        FROM recent_ids CROSS JOIN crawl_runs AS runs ON runs.id = recent_ids.id
        CROSS JOIN sources ON sources.source_key = runs.source_key
        ORDER BY runs.id DESC
      `)
    : db
        .prepare(
          `
          WITH archive_sources AS (
            SELECT source_key, site_name, board_name
            FROM sources
            WHERE archive_key = ?
              AND EXISTS (SELECT 1 FROM archives WHERE archive_key = ? AND is_public = 1)
          )
          SELECT runs.source_key, sources.site_name, sources.board_name,
                 runs.run_type, runs.status, runs.scanned_pages, runs.scanned_posts,
                 runs.matched_posts, runs.started_at, runs.finished_at,
                 CASE
                   WHEN runs.status IN ('failed', 'blocked')
                    AND runs.error_message IS NOT NULL
                    AND TRIM(runs.error_message) <> ''
                   THEN 1
                   ELSE 0
                 END AS had_error
          FROM archive_sources AS sources
          INNER JOIN crawl_runs AS runs
            ON runs.id IN (
              SELECT source_runs.id
              FROM crawl_runs AS source_runs
              WHERE source_runs.source_key = sources.source_key
              ORDER BY source_runs.id DESC
              LIMIT 10
            )
          ORDER BY runs.id DESC
          LIMIT 10
          `
        )
        .bind(target, target);
}

function publicRuns(rows) {
  return (rows ?? []).map(
    ({ had_error: hadError, error_message: _discardedError, ...run }) => ({
      ...run,
      error_message: Number(hadError)
        ? "수집 처리 중 오류가 발생했습니다."
        : null,
    })
  );
}

function firstResult(result) {
  return result?.results?.[0] ?? null;
}

function meteredDatabase(binding, usage) {
  const record = (result) => {
    usage.statements += 1;
    const meta = result?.meta;
    if (!Number.isFinite(meta?.rows_read) || !Number.isFinite(meta?.rows_written)) {
      usage.incomplete_meta += 1;
    } else {
      usage.rows_read += meta.rows_read;
      usage.rows_written += meta.rows_written;
    }
    return result;
  };
  const wrap = (statement) => ({
    statement,
    bind(...values) { return wrap(statement.bind(...values)); },
    async all() { return record(await statement.all()); },
  });
  return {
    prepare(sql) { return wrap(binding.prepare(sql)); },
    async batch(statements) {
      return (await binding.batch(statements.map((item) => item.statement))).map(record);
    },
  };
}

export async function onRequestGet(context) {
  const usage = { endpoint: "archive", cache: "unresolved", statements: 0,
    rows_read: 0, rows_written: 0, incomplete_meta: 0, outcome: "ok" };
  try {
    const url = new URL(context.request.url);
    const target = (url.searchParams.get("target") || DEFAULT_TARGET).trim();
    if (!TARGET_PATTERN.test(target)) {
      return jsonResponse({ error: "Unknown archive target." }, 400);
    }

    const listOnly = url.searchParams.get("view") === "list";
    const runsOnly = url.searchParams.get("view") === "runs";
    usage.view = runsOnly ? "runs" : listOnly ? "list" : "full";
    const pageSize = normalizePositiveInteger(
      url.searchParams.get("page_size"),
      DEFAULT_PAGE_SIZE,
      MAX_PAGE_SIZE
    );
    const maxPage = Math.max(1, Math.floor(Number.MAX_SAFE_INTEGER / pageSize));
    const requestedPage = normalizePositiveInteger(
      url.searchParams.get("page"),
      DEFAULT_PAGE,
      maxPage
    );
    const query = normalizeSearch(url.searchParams.get("q"));
    if (query === null) {
      return jsonResponse({ error: "검색어가 너무 깁니다. 한글 기준 16자 이내로 줄여 주세요.", code: "search_too_long" }, 400);
    }
    const minUpvotes = normalizeMinimum(url.searchParams.get("min_upvotes"));
    const minComments = normalizeMinimum(url.searchParams.get("min_comments"));
    const subject = normalizeSubject(url.searchParams.get("subject"));
    if (subject === null) {
      return jsonResponse({ error: "Subject filter must be 100 characters or fewer." }, 400);
    }
    const material = url.searchParams.get("material") || "";
    if (url.searchParams.getAll("material").length > 1 ||
        (material && (target !== AI_PRACTICE_TARGET || !["experience", "reference", "no-issues"].includes(material)))) {
      return jsonResponse({ error: "Invalid AI practice material filter." }, 400);
    }
    const topicId = normalizeTopicId(url.searchParams.get("topic"));
    if (topicId === null) {
      return jsonResponse({ error: "Topic filter must be a positive integer." }, 400);
    }
    const allArchives = target === ALL_TARGET;
    const excludedArchives = normalizeExcludedArchives(url.searchParams);
    if (excludedArchives === null) {
      return jsonResponse({ error: "Archive filters are invalid." }, 400);
    }
    if (!allArchives && excludedArchives.length > 0) {
      return jsonResponse({ error: "Archive filters require the all target." }, 400);
    }
    if (allArchives && topicId > 0) {
      return jsonResponse({ error: "Topic filters are unavailable for this archive." }, 400);
    }
    const defaultSort = target === AI_PRACTICE_TARGET ? "first_published_at" : "created_at";
    const requestedSort = url.searchParams.get("sort") || defaultSort;
    if (requestedSort === "first_published_at" && target !== AI_PRACTICE_TARGET) {
      return jsonResponse({ error: "First publication ordering requires the AI practice target." }, 400);
    }
    const sort = Object.hasOwn(SORT_COLUMNS, requestedSort) ? requestedSort : defaultSort;
    const period = archivePeriod(url.searchParams);
    if (period === false || (period && sort !== defaultSort)) {
      return jsonResponse({ error: "Invalid archive date range or ordering." }, 400);
    }
    const matchCandidates = hasPostFilters({
      query,
      minUpvotes,
      minComments,
      subject,
      topicId,
      material,
    });
    const filteredMode = matchCandidates || Boolean(period);
    const signature = cursorFilterSignature({
      target,
      pageSize,
      query,
      minUpvotes,
      minComments,
      subject,
      topicId,
      material,
      period,
      sort,
      excludedArchives,
    });
    const rawCursor = String(url.searchParams.get("cursor") || "").trim();
    const cursor = decodeCursor(rawCursor, signature, sort);
    if (cursor === false || (cursor && (cursor.page > maxPage ||
        (period?.start && cursor.key[0] < period.start) || (period?.end && cursor.key[0] >= period.end)))) {
      return jsonResponse({ error: "Archive cursor is invalid or expired." }, 400);
    }
    const seekRaw = url.searchParams.get("seek");
    const seek = seekRaw === null ? 0 : Number(seekRaw);
    if (seekRaw !== null && (!filteredMode || !listOnly || cursor?.direction === "previous"
        || !/^[2-5]$/u.test(seekRaw) || seek > QUICK_PAGE_COUNT || seek <= (cursor?.page ?? 1))) {
      return jsonResponse({ error: "Invalid filtered page." }, 400);
    }

    // This endpoint contains only public data. Personal feedback and auth stay
    // in their separate no-store endpoints; cookies do not vary this response.
    const rankRequested = !runsOnly && url.searchParams.get("jump") === "1" && !cursor && requestedPage > QUICK_PAGE_COUNT;
    const rankEligible = !runsOnly && context.env.ARCHIVE_RANK_JUMPS !== "0" && !filteredMode && sort === "created_at"
      && [20, 30, 50, 100].includes(pageSize);
    if (rankRequested && !rankEligible) {
      return rankUnavailable();
    }
    const bypassCache = context.request.headers.get("x-tc-refresh") === "1" ||
      /(?:no-cache|no-store)/i.test(context.request.headers.get("cache-control") || "");
    // The last button always resolves the current end, but can share metadata.
    const liveEnd = !cursor && !filteredMode && requestedPage === maxPage;
    const cacheable = !rankRequested && !liveEnd && !bypassCache;
    const metadataCache = bypassCache ? null : globalThis.caches?.default;
    const edgeCache = cacheable ? metadataCache : null;
    const cacheKey = runsOnly
      ? new Request(new URL(`/api/archive?format=runs-v1&target=${encodeURIComponent(target)}`, url.origin))
      : buildCacheKey(url, {
        target,
        pageSize,
        requestedPage: cursor?.page ?? (filteredMode ? 1 : requestedPage),
        query,
        minUpvotes,
        minComments,
        subject,
        topicId,
        material,
        period,
        sort,
        excludedArchives,
        cursor: rawCursor,
        seek,
      });
    usage.cache = cacheable ? "miss" : "bypass";
    if (edgeCache) {
      const cached = await matchPublicCache(edgeCache, cacheKey);
      if (cached) {
        usage.cache = "hit";
        const response = new Response(cached.body, cached);
        response.headers.set("x-tc-cache", "hit");
        return response;
      }
    }

    const db = meteredDatabase(context.env.DB, usage);
    if (runsOnly) {
      // Keep the public-target check and history in the same DB snapshot.
      const runs = recentRunsStatement(db, target);
      const [catalog, result] = allArchives
        ? [null, await runs.all()]
        : await db.batch([
          db.prepare("SELECT archive_key FROM archives WHERE archive_key = ? AND is_public = 1").bind(target),
          runs,
        ]);
      if (catalog && !catalog.results.length) return jsonResponse({ error: "Unknown archive target." }, 400);
      const response = jsonResponse({ target, runs: publicRuns(result.results) }, 200, cacheable);
      response.headers.set("x-tc-cache", usage.cache);
      if (edgeCache) await storePublicCache(edgeCache, cacheKey, response.clone(), context);
      return response;
    }
    const readHeads = !filteredMode && !cursor && requestedPage === 1 && sort === "created_at";
    const headScope = !allArchives ? "archive.archive_key = ?" : excludedArchives.length
      ? `archive.archive_key NOT IN (${excludedArchives.map(() => "?").join(",")})` : "1";
    let statsStatement = db
      .prepare(
        `
        SELECT archive.archive_key, archive.display_name, archive.description,
               archive.content_kind, archive.display_order, archive.updated_at,
               ${readHeads ? `CASE WHEN ${headScope} THEN (
                 SELECT json_array(b.bucket,json(b.ids)) FROM archive_arrival_groups b
                 WHERE b.archive_key=archive.archive_key ORDER BY b.bucket DESC LIMIT 1
               ) END AS reading_bucket,` : ""}
               ${rankEligible && !rankRequested ? "(SELECT mode FROM archive_rank_state WHERE id = 1) AS rank_mode," : ""}
               COALESCE(stats.active_post_count, 0) AS active_post_count,
               COALESCE(stats.latest_seen_at, '') AS latest_seen_at,
               COALESCE(stats.stats_version, 0) AS stats_version,
               COALESCE(stats.subject_options_json, '[]') AS subject_options_json
        FROM archives AS archive
        LEFT JOIN archive_stats AS stats
          ON stats.archive_key = archive.archive_key
        WHERE archive.is_public = 1
        ORDER BY archive.display_order ASC, archive.archive_key ASC
        `
      );
    if (readHeads && (!allArchives || excludedArchives.length)) {
      statsStatement = statsStatement.bind(...(allArchives ? excludedArchives : [target]));
    }
    const [statsResult, rankState] = rankRequested
      ? await db.batch([statsStatement, db.prepare(rankStateSql)])
      : [await statsStatement.all()];
    const publicStatsRows = statsResult.results ?? [];
    const initialRank = rankState?.results[0];
    const rankSupported = rankEligible && (initialRank?.mode ?? publicStatsRows[0]?.rank_mode) === "public";
    if (rankRequested && !rankSupported) return rankUnavailable();
    const selectedArchiveRow = allArchives
      ? null
      : publicStatsRows.find((row) => row.archive_key === target);
    const archive = allArchives ? ALL_ARCHIVE : publicArchive(selectedArchiveRow);
    if (!archive) {
      return jsonResponse({ error: "Unknown archive target." }, 400);
    }
    const relevantStatsRows = selectStatsRows(
      publicStatsRows,
      target,
      excludedArchives
    );
    const statsSummary = summarizeStats(relevantStatsRows);
    let totalPosts = statsSummary.totalPosts;
    let exactTotalPages = Math.ceil(totalPosts / pageSize);
    const sequentialMode = rankRequested || filteredMode || allArchives || Boolean(cursor) || exactTotalPages > QUICK_PAGE_COUNT;
    const totalPages = sequentialMode ? null : exactTotalPages;
    let page = cursor?.page ?? (filteredMode ? 1
      : Math.min(requestedPage, Math.max(exactTotalPages, 1)));
    if (!rankRequested && sequentialMode && !filteredMode && !cursor && page > QUICK_PAGE_COUNT && page !== exactTotalPages) {
      return jsonResponse({ error: "1~5페이지는 바로 이동할 수 있습니다. 그 이후는 이전·다음으로 이동해 주세요.", code: "deep_page_requires_cursor" }, 400);
    }
    // Numeric jumps on small archives seek from the nearest end; large archives
    // and sparse filters use bounded candidate windows and tuple cursors.
    let offset = (page - 1) * pageSize;
    const reverseOffset = Math.max(0, totalPosts - offset - pageSize);
    const reversePage = !rankRequested && !cursor && !filteredMode && page > 1 && reverseOffset < offset;
    const direction = cursor?.direction ?? (reversePage ? "previous" : "next");
    const visibleLimit = reversePage ? Math.min(pageSize, Math.max(0, totalPosts - offset)) : pageSize;
    const shallowSkip = !rankRequested && (sequentialMode || sort === "added") && !filteredMode && !cursor
      ? (reversePage ? reverseOffset : offset) : 0;
    const candidateLimit = filteredMode ? MAX_SCAN_ROWS : shallowSkip + visibleLimit + 1;
    const communityArchive = archive.content_kind === "community";
    if (!communityArchive && topicId > 0) {
      return jsonResponse({ error: "Topic filters are unavailable for this archive." }, 400);
    }

    // Share page-independent public metadata across sorts/pages. The catalog
    // comes from the fresh stats lookup, so a changed public archive set cannot
    // reuse metadata from an earlier visibility configuration.
    const metadataUrl = new URL("/api/archive-metadata", url.origin);
    metadataUrl.searchParams.set("format", listOnly ? "list-v1" : "public-v1");
    metadataUrl.searchParams.set("target", target);
    metadataUrl.searchParams.set("catalog", JSON.stringify(publicStatsRows.map(row =>
      [row.archive_key, row.content_kind]).sort((a, b) => a[0].localeCompare(b[0]))));
    const metadataKey = new Request(metadataUrl.toString());
    const jumpKey = rankRequested && metadataCache && !liveEnd && Number.isSafeInteger(initialRank.revision)
      ? jumpCacheKey(cacheKey, initialRank.revision, publicStatsRows) : null;
    let cachedMetadata = null;
    if (metadataCache) {
      const [entry, jump] = await Promise.all([
        matchPublicCache(metadataCache, metadataKey),
        jumpKey ? matchPublicCache(metadataCache, jumpKey) : null,
      ]);
      if (jumpKey) usage.cache = "rank-miss";
      const remaining = Number(jump?.headers.get("x-tc-expires-at")) - Date.now();
      if (jump?.status === 200 && remaining > 0 && remaining <= JUMP_TTL_SECONDS * 1000) {
        usage.cache = "rank-hit";
        const response = new Response(jump.body, jump);
        response.headers.set("cache-control", "no-store");
        response.headers.set("x-tc-cache", usage.cache);
        response.headers.set("x-tc-expires-at", String(Date.now()));
        return response;
      }
      try {
        const value = entry ? await entry.json() : null;
        if (value && Array.isArray(value.sources) && Array.isArray(value.runs)
            && Number.isFinite(value.expires_at) && value.expires_at > Date.now()
            && value.expires_at <= Date.now() + 120_000) cachedMetadata = value;
      } catch { /* Metadata cache misses/failures fall back to the bounded DB queries. */ }
    }
    usage.metadata_cache = cachedMetadata ? "hit" : bypassCache ? "bypass" : "miss";

    const sourceStatement = allArchives
      ? db.prepare(
          `
          SELECT sources.source_key, sources.archive_key, sources.site_name,
                 sources.board_name, sources.board_url, sources.min_upvotes,
                 sources.min_comments, sources.updated_at
          FROM archives AS source_archive
          CROSS JOIN sources ON sources.archive_key = source_archive.archive_key
          WHERE source_archive.is_public = 1
          ORDER BY source_archive.display_order ASC, sources.source_key ASC
          `
        )
      : db
          .prepare(
            `
            SELECT source_key, archive_key, site_name, board_name, board_url,
                   min_upvotes, min_comments, updated_at
            FROM sources
            WHERE archive_key = ?
            ORDER BY source_key ASC
            `
          )
          .bind(target);
    const batchStatements = cachedMetadata ? [] : [sourceStatement];
    if (!cachedMetadata && !listOnly) batchStatements.push(recentRunsStatement(db, target));
    let selectedTopicIndex = -1;
    let topicLatestIndex = -1;
    if (communityArchive && topicId > 0) {
      selectedTopicIndex = batchStatements.length;
      batchStatements.push(
        db
          .prepare(
            `
            SELECT id AS topic_id, label
            FROM community_topics
            WHERE id = ? AND archive_key = ?
            LIMIT 1
            `
          )
          .bind(topicId, target)
      );
    }
    if (communityArchive && !cachedMetadata) {
      topicLatestIndex = batchStatements.length;
      batchStatements.push(
        db
          .prepare(
            `
            SELECT payload_json
            FROM community_topic_latest
            WHERE archive_key = ?
            LIMIT 1
            `
          )
          .bind(target)
      );
    }
    const requestedPostIndex = batchStatements.length;
    const columns = `archive_key, source_key, external_post_id, subject, title, post_url,
      original_title, summary, publisher, content_kind, evidence_level,
      created_at, created_at_raw, created_at_basis, created_at_precision, first_published_at,
      upvotes, comments, qualifies_by, fetched_at, first_seen_at, last_seen_at,
      status, id AS cursor_id`;
    let batchResults;
    let rankedRevision;
    let filterStatement;
    let probeArrivals = false;
    let firstLimit = candidateLimit;
    if (rankRequested) {
      const ranked = await readRankedPage(db, relevantStatsRows.map(row => row.archive_key),
        allArchives ? excludedArchives : null, requestedPage, pageSize, columns, batchStatements, initialRank);
      if (!ranked) return rankUnavailable();
      rankedRevision = ranked.revision;
      batchResults = ranked.results;
      page = ranked.page;
      totalPosts = ranked.total;
      exactTotalPages = Math.ceil(totalPosts / pageSize);
      offset = (page - 1) * pageSize;
    } else if (sequentialMode || sort === "added") {
      const filter = buildCandidateFilter(query, minUpvotes, minComments, subject, topicId, material);
      // SQLite merges the ordered archive index scans up to one shared limit. Private and
      // excluded rows must never become an exposed continuation boundary.
      const candidateArchives = allArchives ? relevantStatsRows.map((row) => row.archive_key) : [target];
      const order = buildOrderClause(sort, direction, matchCandidates ? "id" : "cursor_id");
      const selection = matchCandidates ? columns.replace("id AS cursor_id", "id") : columns;
      filterStatement = (at, limit, probe = false) => {
        if (sort === "added") {
          const source = addedWindow(candidateArchives, at, direction, limit, selection, probe);
          if (!filteredMode) return db.prepare(source.sql).bind(...source.bindings);
          return db.prepare(`WITH candidates AS NOT MATERIALIZED (${source.sql})
            SELECT ${columns}, CASE WHEN ${filter.sql} THEN 1 ELSE 0 END AS matches_filter
            FROM candidates AS posts ORDER BY ${order}`).bind(...source.bindings, ...filter.bindings);
        }
        const bound = buildCursorBoundary(sort, at, period);
        const bindings = [];
        const queries = candidateArchives.map(archiveKey => {
          bindings.push(archiveKey, ...bound.bindings, archiveKey);
          return `SELECT ${selection} FROM posts
            WHERE posts.status = 'active' AND posts.archive_key = ?
            ${bound.sql ? `AND ${bound.sql}` : ""}
            AND EXISTS (SELECT 1 FROM archives WHERE archive_key = ? AND is_public = 1)`;
        });
        const sql = queries.join(" UNION ALL ") || `SELECT ${selection} FROM posts WHERE 0`;
        const window = `${sql} ORDER BY ${order} LIMIT ${limit}`;
        if (!matchCandidates) return db.prepare(window).bind(...bindings);
        // LIMIT stays inside the ordered index scan. Compute the match in
        // projection, never in WHERE, so sparse searches cannot read past it.
        return db.prepare(`
          WITH candidates AS NOT MATERIALIZED (${window})
          SELECT ${columns}, CASE WHEN ${filter.sql} THEN 1 ELSE 0 END AS matches_filter
          FROM candidates AS posts
          ORDER BY ${order}
        `).bind(...bindings, ...filter.bindings);
      };
      if (period && !matchCandidates) {
        firstLimit = (Math.max(page, seek) - page + 1) * pageSize + 1;
      } else if (filteredMode && !query && !topicId && !subject) {
        // In a recent issue-heavy window, 30 experience reports and 30
        // non-issue articles occupied 256 and 176 positions respectively.
        // These estimates affect only the first probe. Seek continues a
        // sparse page to the same 512-row boundary.
        const factor = material === "experience" ? 9 : material === "no-issues" ? 7 : 2;
        firstLimit = Math.min(MAX_SCAN_ROWS, Math.max(96, (Math.max(page, seek) - page + 1) * pageSize * factor + 1));
      }
      probeArrivals = sort === "added" && !filteredMode && candidateArchives.length > 0 &&
        firstLimit <= 101 && totalPosts >= firstLimit &&
        totalPosts * 8 >= publicStatsRows.reduce((sum, row) => sum + normalizeCount(row.active_post_count), 0);
      batchStatements.push(filterStatement(cursor, firstLimit, probeArrivals));
    } else {
      batchStatements.push(db.prepare(`
        SELECT ${columns} FROM posts WHERE archive_key = ? AND status = 'active'
        AND EXISTS (SELECT 1 FROM archives WHERE archive_key = posts.archive_key AND is_public = 1)
        ORDER BY ${buildOrderClause(sort, direction)} LIMIT ? OFFSET ?
      `).bind(target, visibleLimit, reversePage ? reverseOffset : offset));
    }

    // Recheck the highest ID against live public rows in the same batch as
    // the listing. Never walk backwards through hidden or missing rows.
    const heads = new Map();
    if (readHeads && relevantStatsRows.length <= MAX_ARCHIVE_FILTER_KEYS) {
      for (const row of relevantStatsRows) {
        const id = arrivalHead(row);
        if (id) heads.set(row.archive_key, id);
      }
    }
    const headIndex = batchStatements.length;
    if (heads.size) {
      batchStatements.push(db.prepare(`SELECT p.archive_key, p.id AS post_id FROM posts p
        CROSS JOIN archives a ON a.archive_key=p.archive_key AND a.is_public=1
        WHERE p.status='active' AND p.id IN (${[...heads].map(() => "?").join(",")})`).bind(...heads.values()));
    }
    batchResults ??= await db.batch(batchStatements);
    const sourceResult = batchResults[0];
    const runResult = batchResults[1];
    let requestedPostResult = batchResults[requestedPostIndex];
    // A sparse rowid range says nothing about the end of the archive.
    // Discard it entirely and use one fresh visibility-checked result.
    if (probeArrivals && requestedPostResult.results.length < firstLimit) {
      requestedPostResult = await filterStatement(cursor, firstLimit).all();
    }
    const selectedTopicResult = selectedTopicIndex >= 0
      ? batchResults[selectedTopicIndex]
      : null;
    const topicLatestResult = topicLatestIndex >= 0
      ? batchResults[topicLatestIndex]
      : null;

    const archives = [
      ...publicStatsRows
        .map(row => ({ ...publicArchive(row),
          active_post_count: normalizeCount(row.active_post_count),
          stats_version: normalizeCount(row.stats_version) }))
        .filter((candidate) => candidate?.archive_key !== ALL_TARGET),
      ALL_ARCHIVE,
    ];
    const sources = cachedMetadata?.sources ?? sourceResult.results ?? [];
    const selectedTopic = firstResult(selectedTopicResult);
    if (topicId > 0 && !selectedTopic) {
      return jsonResponse({ error: "Unknown topic filter." }, 400);
    }
    let topicTrends = cachedMetadata ? cachedMetadata.topic_trends : communityArchive
      ? publicLatestTopicTrends(firstResult(topicLatestResult))
      : null;
    if (!cachedMetadata && communityArchive && !topicTrends) {
      topicTrends = await loadLegacyTopicTrends(db, target);
    }
    const runs = listOnly ? [] : cachedMetadata?.runs ?? publicRuns(runResult.results);
    if (!cachedMetadata && metadataCache) {
      const metadata = { sources, runs, topic_trends: topicTrends, expires_at: Date.now() + 120_000 };
      await storePublicCache(metadataCache, metadataKey, jsonResponse(metadata), context);
    }
    let postRows = (requestedPostResult.results ?? []).slice(shallowSkip);
    let jumpStarts;
    let seekBoundary;
    if (filteredMode && (seek || firstLimit < candidateLimit)) {
      const result = await seekFiltered({ rows: postRows, limit: firstLimit, statement: filterStatement,
        sort, page, pageSize, signature, seek, direction });
      page = result.page;
      offset = (page - 1) * pageSize;
      postRows = result.rows;
      if (seek) jumpStarts = result.starts;
      seekBoundary = result.boundary;
    }
    const matchingRows = sequentialMode
      ? postRows.filter((row) => Number(row.matches_filter ?? 1) === 1) : postRows;
    const hasExtraRow = matchingRows.length > visibleLimit;
    const queryRows = matchingRows.slice(0, visibleLimit);
    const scannedThrough = hasExtraRow ? queryRows.at(-1) : postRows.at(-1);
    const canContinue = hasExtraRow || postRows.length === candidateLimit;
    const visibleRows = direction === "previous" ? [...queryRows].reverse() : queryRows;
    const hasPrevious = sequentialMode
      ? direction === "previous" ? page > 1 && canContinue : page > 1 : page > 1;
    const hasNext = rankRequested ? page < exactTotalPages : sequentialMode
      ? direction === "previous" ? !reversePage : canContinue : page < exactTotalPages;
    const exhaustedBoundary = seekBoundary ?? (cursor ? {
      cursor_id: cursor.key.at(-1),
      [isDateSort(sort) ? SORT_COLUMNS[sort] : "created_at"]: cursor.key.at(-2),
      ...(isDateSort(sort) ? {} : { [sort]: cursor.key[0] }),
    } : null);
    const previousBoundary = (direction === "previous" ? scannedThrough : postRows[0]) ?? exhaustedBoundary;
    const nextBoundary = (direction === "previous" ? postRows[0] : scannedThrough) ?? exhaustedBoundary;
    const previousCursor = sequentialMode && hasPrevious && previousBoundary
      ? makeCursor("previous", page - 1, previousBoundary, sort, signature, postRows.length === 0) : null;
    const nextCursor = sequentialMode && hasNext && nextBoundary
      ? makeCursor("next", page + 1, nextBoundary, sort, signature, postRows.length === 0) : null;
    const posts = visibleRows.map(({ cursor_id: post_id, matches_filter: _match, ...fields }) => {
      const post = { ...fields, post_id };
      return post.archive_key === "game-news"
        ? { ...post, feedback_key: String(post.external_post_id || "") } : post;
    });
    const arrivalHeads = (heads.size ? batchResults[headIndex].results : [])
      .filter(row => heads.get(row.archive_key) === row.post_id && posts.some(p => p.archive_key === row.archive_key))
      .map(({ archive_key, post_id }) => ({ archive_key, post_id }));
    const visibleFrom = posts.length > 0 ? offset + 1 : 0;
    const visibleTo = posts.length > 0 ? offset + posts.length : 0;

    const response = jsonResponse({
      target,
      archives,
      archive,
      sources,
      source: sources[0] ?? null,
      subject_options: statsSummary.subjectOptions,
      selected_topic: selectedTopic
        ? {
            topic_id: Number(selectedTopic.topic_id),
            label: String(selectedTopic.label ?? ""),
          }
        : null,
      topic_trends: topicTrends,
      summary: {
        total_posts: totalPosts,
        filtered_posts: filteredMode ? null : totalPosts,
        latest_seen_at: statsSummary.latestSeenAt,
        stats_version: statsSummary.statsVersion,
        ...(arrivalHeads.length ? { arrival_heads: arrivalHeads } : {}),
        exported_posts: posts.length,
        recent_runs: listOnly ? null : runs.length,
      },
      pagination: {
        mode: sequentialMode ? "sequential" : "numbered",
        ...(sequentialMode ? { bounded_scan: true, last_page: filteredMode ? null : exactTotalPages } : {}),
        ...(filteredMode ? { scan_window: scanWindow(postRows, scannedThrough, sort) } : {}),
        page,
        page_size: pageSize,
        total_pages: totalPages,
        quick_page_count: filteredMode ? null : Math.min(QUICK_PAGE_COUNT, exactTotalPages),
        ...(rankSupported && exactTotalPages > QUICK_PAGE_COUNT + 1 ? { rank_jump: true } : {}),
        visible_from: visibleFrom,
        visible_to: visibleTo,
        has_previous: hasPrevious,
        has_next: hasNext,
        previous_cursor: previousCursor,
        next_cursor: nextCursor,
        ...(jumpStarts ? { seek_cursors: jumpStarts } : {}),
      },
      ...(listOnly ? { runs_deferred: true } : { runs }),
      posts,
    }, 200, cacheable);
    response.headers.set("x-tc-cache", usage.cache);
    if (cacheable && cachedMetadata) {
      // Layering response caches must not extend metadata freshness to 240s.
      const remaining = Math.max(0, Math.floor((cachedMetadata.expires_at - Date.now()) / 1000));
      response.headers.set("cache-control", `public, max-age=${Math.min(15, remaining)}, s-maxage=${remaining}`);
    }
    const responseTtl = Number(response.headers.get("cache-control").match(/s-maxage=(\d+)/)?.[1] ?? 0);
    response.headers.set("x-tc-expires-at", String(Date.now() + responseTtl * 1000));
    if (edgeCache) {
      await storePublicCache(edgeCache, cacheKey, response.clone(), context);
    } else if (jumpKey && page === requestedPage && rankedRevision === initialRank.revision) {
      const now = Date.now();
      const ttl = Math.min(JUMP_TTL_SECONDS, cachedMetadata
        ? Math.floor((cachedMetadata.expires_at - now) / 1000) : JUMP_TTL_SECONDS);
      if (ttl > 0) {
        const copy = response.clone();
        copy.headers.set("cache-control", `public, max-age=${ttl}, s-maxage=${ttl}`);
        copy.headers.set("x-tc-expires-at", String(now + ttl * 1000));
        await storePublicCache(metadataCache, jumpKey, copy, context);
      }
    }
    return response;
  } catch (error) {
    usage.outcome = "failed";
    console.error("Archive API failed", { name: error?.name || "Error" });
    return jsonResponse({ error: "Failed to load archive data from D1." }, 500);
  } finally {
    console.log(JSON.stringify({ d1_api_usage: usage }));
  }
}
