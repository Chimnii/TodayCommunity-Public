// Only public display fields can be read from this store. Selection, user
// authorization, visibility, filters, ordering and counts stay in the main DB.
const PREFIX = "d1p1:";
const KEY = /^[A-Za-z0-9_-]{43}$/u;
const FIELDS = ["post_url", "summary", "publisher", "content_kind", "evidence_level",
  "created_at_raw", "fetched_at", "qualifies_by"];
const encoder = new TextEncoder();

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
  const doc = JSON.parse(data);
  if (doc?.v !== 1 || !Number.isSafeInteger(doc.post_id) || doc.post_id < 1
      || !FIELDS.every(k => typeof doc[k] === "string" || doc[k] === null)
      || ![doc.created_at_raw, doc.fetched_at, doc.qualifies_by, doc.post_url].every(v => typeof v === "string")
      || !/^https:\/\/[^\s\\]+$/iu.test(doc.post_url)) throw new PostArchiveUnavailable();
  const url = new URL(doc.post_url);
  if (url.username || url.password || !url.hostname) throw new PostArchiveUnavailable();
  return doc;
}

export async function hydratePosts(rows, store, archiveKey) {
  const pending = rows.filter(row => typeof row.post_url === "string" && row.post_url.startsWith(PREFIX));
  if (!pending.length) return;
  try {
    const keys = [...new Set(pending.map(row => row.post_url.slice(PREFIX.length)))];
    if (!store || keys.length > 200 || keys.some(key => !KEY.test(key))) throw new PostArchiveUnavailable();
    const result = await store.prepare(
      "SELECT digest,data FROM post_documents WHERE digest IN (SELECT value FROM json_each(?))"
    ).bind(JSON.stringify(keys)).all();
    if (result?.results?.length !== keys.length) throw new PostArchiveUnavailable();
    const docs = new Map(await Promise.all(result.results.map(async ({ digest, data }) =>
      [digest, await verify(data, digest)])));
    const checked = pending.map(row => {
      const doc = docs.get(row.post_url.slice(PREFIX.length));
      if (!doc || doc.post_id !== row.post_id || doc.archive_key !== (row.archive_key ?? archiveKey)
          || doc.external_post_id !== (row.external_post_id ?? row.post_key)
          || (row.source_key != null && row.source_key !== doc.source_key)) {
        throw new PostArchiveUnavailable();
      }
      return [row, doc];
    });
    for (const [row, doc] of checked) {
      for (const key of FIELDS) {
        if (Object.hasOwn(row, key)) row[key] = doc[key];
      }
    }
  } catch {
    // Neither an internal pointer nor a partially hydrated page may be cached.
    throw new PostArchiveUnavailable();
  }
}
