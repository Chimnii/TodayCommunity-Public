// The main DB still determines access, ordering, counters and bounded windows.
// v2 also holds titles; only authorized rows may be looked up, including search.
const PREFIX = "d1p1:";
const PACK = "d1p2:";
const KEY = /^[A-Za-z0-9_-]{43}$/u;
const FIELDS = ["post_url", "summary", "publisher", "content_kind", "evidence_level",
  "created_at_raw", "fetched_at", "qualifies_by"];
const PACK_FIELDS = ["title", "original_title", ...FIELDS];
const encoder = new TextEncoder();

// Uncorrelated maps per query branch, evaluated only for FM rows. The
// outer cursor, status and sort predicates still use the primary indexes.
function fmStamp(table) {
  if (!["posts", "p", "post"].includes(table)) throw new TypeError("Invalid post alias");
  return `json_extract((SELECT stamps FROM fm_search_times), '$."' || ${table}.id || '"')`;
}

export function fmObservation(table) {
  return `CASE WHEN ${table}.archive_key='fmkorea-munich' AND ${table}.post_url NOT GLOB 'd1p[12]:*'
    THEN ${fmStamp(table)} END AS fm_observed_at`;
}

export function fmPostLink(table) {
  const stamp = fmStamp(table);
  return `CASE WHEN ${table}.archive_key='fmkorea-munich' AND ${table}.post_url NOT GLOB 'd1p[12]:*'
    AND ${stamp}>${table}.last_seen_at THEN coalesce(json_extract((SELECT links FROM fm_search_times),
        '$."' || ${stamp} || '"."' || ${table}.id || '"'), ${table}.post_url)
    ELSE ${table}.post_url END AS post_url`;
}

export class PostArchiveUnavailable extends Error {
  constructor() { super("Post archive unavailable"); }
}

async function verify(data, digest) {
  if (typeof data !== "string" || data.length > 32768) throw new PostArchiveUnavailable();
  const bytes = encoder.encode(data);
  if (bytes.length > 32768) throw new PostArchiveUnavailable();
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const address = btoa(String.fromCharCode(...hash)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
  if (address !== digest) throw new PostArchiveUnavailable();
  const value = JSON.parse(data);
  if (value?.v === 1) return { version: 1, get: () => value };
  if (value?.v !== 2 || typeof value.a !== "string" || !value.a || typeof value.s !== "string" || !value.s
      || !Array.isArray(value.p) || !value.p.length || value.p.length > 16) throw new PostArchiveUnavailable();
  const records = new Map();
  for (const tuple of value.p) {
    if (!Array.isArray(tuple) || tuple.length !== 2 + PACK_FIELDS.length
        || !Number.isSafeInteger(tuple[0]) || tuple[0] < 1 || records.has(tuple[0])
        || typeof tuple[1] !== "string" || typeof tuple[2] !== "string"
        || (tuple[3] !== null && typeof tuple[3] !== "string")) throw new PostArchiveUnavailable();
    records.set(tuple[0], tuple);
  }
  return { version: 2, reusable: records.size > 1 && bytes.length <= 4096, get(id) {
    const tuple = records.get(id);
    if (!tuple) throw new PostArchiveUnavailable();
    const doc = { post_id: id, external_post_id: tuple[1], archive_key: value.a, source_key: value.s };
    for (let i = 0; i < PACK_FIELDS.length; i++) doc[PACK_FIELDS[i]] = tuple[i + 2];
    return doc;
  } };
}

function validate(doc) {
  if (!Number.isSafeInteger(doc.post_id) || doc.post_id < 1
      || !FIELDS.every(k => typeof doc[k] === "string" || doc[k] === null)
      || ![doc.created_at_raw, doc.fetched_at, doc.qualifies_by, doc.post_url].every(v => typeof v === "string")
      || !/^https:\/\/[^\s\\]+$/iu.test(doc.post_url)) throw new PostArchiveUnavailable();
  const url = new URL(doc.post_url);
  if (url.username || url.password || !url.hostname) throw new PostArchiveUnavailable();
}

export async function hydratePosts(rows, store, archiveKey) {
  await hydrate(rows, store, archiveKey);
  // Keep the storage-only fields out of JSON, including mixed and saved lists.
  for (const row of rows) {
    const seen = row.fm_observed_at;
    delete row.fm_observed_at;
    if (seen && seen > row.last_seen_at) {
      row.last_seen_at = seen;
      if (Object.hasOwn(row, "fetched_at")) row.fetched_at = seen;
    }
    // The ordered key stays raw in the directory and opaque seek cursors.
    // Only the presentation copy is converted, including topic examples.
    if (typeof row.created_at === "string" && row.created_at.startsWith("U")) {
      const seconds = Number(row.created_at.slice(1));
      if (!/^U[0-9]{12}$/u.test(row.created_at) || seconds < 1797573600 || seconds > 253402300799) {
        throw new PostArchiveUnavailable();
      }
      row.created_at = new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
    }
    const seconds = row.first_seen_s;
    delete row.first_seen_s;
    if (seconds != null) {
      if (!Number.isSafeInteger(seconds) || seconds < -62135596800 || seconds > 253402300799
          || row.first_seen_at !== "") throw new PostArchiveUnavailable();
      row.first_seen_at = new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
    }
    if (row.fetched_at === "=") row.fetched_at = row.last_seen_at;
    if (typeof row.post_url === "string" && row.post_url.startsWith("dc1:")) {
      const match = /^dc1:([sa]):([1-9][0-9]{0,7})$/u.exec(row.post_url);
      if (!match || !/^[1-9][0-9]{0,17}$/u.test(row.external_post_id)) throw new PostArchiveUnavailable();
      const board = match[1] === "s" ? "thesingularity" : "ai_utilize";
      row.post_url = `https://gall.dcinside.com/mgallery/board/view/?id=${board}&no=${row.external_post_id}&page=${match[2]}`;
    }
  }
}

async function hydrate(rows, store, archiveKey, verified) {
  const pending = rows.filter(row => typeof row.post_url === "string"
    && (row.post_url.startsWith(PREFIX) || row.post_url.startsWith(PACK)));
  if (!pending.length) return;
  try {
    const keys = [...new Set(pending.map(row => row.post_url.slice(PREFIX.length)))];
    if (!store || pending.length > 512 || keys.some(key => !KEY.test(key))) throw new PostArchiveUnavailable();
    const docs = new Map();
    const missing = verified ? keys.filter(key => !verified.has(key)) : keys;
    for (let i = 0; i < missing.length; i += 128) {
      const part = missing.slice(i, i + 128);
      const result = await store.prepare(
        "SELECT digest,data FROM post_documents WHERE digest IN (SELECT value FROM json_each(?))"
      ).bind(JSON.stringify(part)).all();
      if (result?.results?.length !== part.length) throw new PostArchiveUnavailable();
      await Promise.all(result.results.map(async ({ digest, data }) => {
        const group = await verify(data, digest);
        docs.set(digest, group);
        if (verified && group.reusable && verified.size < 512) verified.set(digest, group);
      }));
    }
    const checked = pending.map(row => {
      const packed = row.post_url.startsWith(PACK);
      const key = row.post_url.slice(PREFIX.length);
      const group = docs.get(key) ?? verified?.get(key);
      if (group?.version !== (packed ? 2 : 1)) throw new PostArchiveUnavailable();
      const id = row.post_id ?? row.cursor_id;
      const doc = group.get(id);
      validate(doc);
      if (doc.post_id !== id || doc.archive_key !== (row.archive_key ?? archiveKey)
          || doc.external_post_id !== (row.external_post_id ?? row.post_key)
          || (row.source_key != null && row.source_key !== doc.source_key)) {
        throw new PostArchiveUnavailable();
      }
      return [row, doc, packed ? PACK_FIELDS : FIELDS];
    });
    for (const [row, doc, fields] of checked) {
      for (const key of fields) {
        if (Object.hasOwn(row, key)) row[key] = doc[key];
      }
    }
  } catch {
    // Neither an internal pointer nor a partially hydrated page may be cached.
    throw new PostArchiveUnavailable();
  }
}

// Same literal substring rules as SQLite LIKE ... ESCAPE '\': fold ASCII
// letters only. %, _ and backslashes in the query are ordinary characters.
function fold(value) {
  return (value ?? "").replace(/[A-Z]/g, c => c.toLowerCase());
}

// One search request may cross several windows of the same immutable packs,
// particularly when sorted by votes or comments. Keep at most 2 MiB of
// encoded packs per request. Each row still needs its own visibility and
// identity checks, including when a previous window saw the document.
export function archivedTitleMatcher(store, query, seek) {
  if (!query) return rows => rows;
  const verified = seek ? new Map() : null;
  const needle = fold(query);
  return async rows => {
    const selected = rows.filter(row => Number(row.matches_filter) === 1 && row.post_url?.startsWith(PACK));
    if (!selected.length) return rows;
    await hydrate(selected, store, undefined, verified);
    for (const row of selected) {
      if (!fold(row.title).includes(needle) && !fold(row.original_title).includes(needle)) row.matches_filter = 0;
    }
    return rows;
  };
}
