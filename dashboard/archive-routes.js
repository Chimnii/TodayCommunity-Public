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
