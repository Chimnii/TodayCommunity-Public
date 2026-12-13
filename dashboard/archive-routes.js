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

// Use the server's Korean calendar day even in a different browser time zone.
const KST_OFFSET = 9 * 60 * 60 * 1000;

function koreanArchiveDate(timestamp) {
  if (!Number.isFinite(timestamp)) return "";
  const local = new Date(timestamp + KST_OFFSET);
  const year = local.getUTCFullYear();
  return year >= 1000 && year <= 9999 ? local.toISOString().slice(0, 10) : "";
}

// The community date column can show the original local time on hover.
export function communityDateLabel(post) {
  if (post.created_at_basis !== "source" || typeof post.created_at !== "string") return null;
  const isDate = /^\d{4}-\d{2}-\d{2}$/.test(post.created_at);
  if (!isDate && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}.*(?:Z|[+-]\d{2}:\d{2})$/.test(post.created_at)) return null;
  const timestamp = Date.parse(post.created_at);
  const day = koreanArchiveDate(timestamp);
  if (!day) return null;
  const knownTime = !isDate && post.created_at_precision !== "date";
  const clock = knownTime ? new Date(timestamp + KST_OFFSET).toISOString().slice(11, 16) : "";
  const label = clock ? `${day} ${clock} (한국시간)` : day;
  return `작성일 ${label}`;
}
