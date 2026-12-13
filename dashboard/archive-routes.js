export const DEFAULT_TARGET = "dcinside-singularity";
export const ARCHIVE_PATHS = Object.freeze({
  [DEFAULT_TARGET]: "/",
  "dcinside-agent-stack": "/agent-stack",
  "fmkorea-munich": "/munich",
  "game-news": "/game-news",
  "ai-practice": "/ai-practice",
  all: "/all",
  favorites: "/favorites",
});

// These parameters identify referrals without changing the public document.
export const TRACKING_QUERY_KEYS = new Set(["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "utm_id", "gclid", "fbclid", "msclkid"]);

const targetsByPath = new Map(Object.entries(ARCHIVE_PATHS).map(([target, path]) => [path, target]));

export function archiveTargetFromUrl(url) {
  if (url.pathname === "/") return url.searchParams.get("target") ?? DEFAULT_TARGET;
  return targetsByPath.get(url.pathname.replace(/\/$/, "")) ?? "";
}

// The period picker and the server's scanned range share a fixed Korean day,
// even in a browser configured for a different time zone.
export function koreanArchiveDate(timestamp) {
  if (!Number.isFinite(timestamp)) return "";
  const local = new Date(timestamp + 9 * 60 * 60 * 1000);
  const year = local.getUTCFullYear();
  return year >= 1000 && year <= 9999 ? local.toISOString().slice(0, 10) : "";
}

// Both dates are inclusive Korean calendar days. Compare UTC prefixes so
// midnight works for second and millisecond timestamps without a SQL cast.
export function archivePeriod(params) {
  const from = params.get("from") || "";
  const to = params.get("to") || "";
  if (params.getAll("from").length > 1 || params.getAll("to").length > 1) return false;
  if (!from && !to) return null;
  for (const day of [from, to]) {
    if (!day) continue;
    if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(day)) return false;
    const midnight = Date.parse(day + "T00:00:00Z");
    if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) return false;
  }
  if (from && to && from > to) return false;
  const boundary = (day, offset) => day
    ? new Date(Date.parse(day + "T00:00:00+09:00") + offset).toISOString().slice(0, 19) : "";
  return { from, to, start: boundary(from, 0), end: boundary(to, 86_400_000) };
}
