import { AuthConfigurationError, resolveAuthIdentity } from "./_auth.js";

const limits = { bytes: 500_000_000, rows_read: 5_000_000, rows_written: 100_000 };
const iso = value => typeof value === "string" && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString() : null;
const stages = ["title", "body", "selected", "approved"];
const sources = ["dcinside-singularity", "dcinside-ai-utilize"];
const queueEligible = `(q.processed_instruction_version IS NULL OR CASE WHEN json_valid(q.descriptor_json)
  THEN json_type(q.descriptor_json,'$.metadata.followup_cursor')='object' ELSE 0 END)`;

function reply(body, status, cookies = []) {
  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store", Vary: "Cookie", "X-Robots-Tag": "noindex, nofollow",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(JSON.stringify(body), { status, headers });
}

const usageKeys = ["rows_read", "rows_written", "runs"];

function usageDays(hourly, lanes, hour) {
  const today = Math.floor(hour / 24);
  const days = Array.from({ length: 8 }, (_, i) => ({
    utc_day: new Date((today - i) * 86400000).toISOString().slice(0, 10),
    hours: 0, rows_read: 0, rows_written: 0, runs: 0, jobs: [],
  }));
  for (const item of hourly) {
    const day = days[today - Math.floor(item.hour_utc / 24)];
    if (!day || item.hour_utc > hour) continue;
    day.hours++;
    for (const key of usageKeys) day[key] += Number(item[key]);
  }
  // The old writer only recorded totals. Surface incomplete coverage rather
  // than distributing historical costs to guessed clients.
  for (const { lane, states } of lanes) {
    if (!["dc", "finalize", "fm", "ai", "curation", "game"].includes(lane)) continue;
    for (const job of lane === "game" ? ["game", "topics"] : [lane]) {
      for (const [i, day] of days.entries()) {
        const entry = states._usage?.[job]?.[`d${(today - i) % 8}`];
        if (!Array.isArray(entry) || entry.length !== 4 || entry[0] !== day.utc_day) continue;
        const [, rows_read, rows_written, runs] = entry;
        if (![rows_read, rows_written, runs].every(n => Number.isSafeInteger(n) && n >= 0) || !runs) continue;
        day.jobs.push({ job, rows_read, rows_written, runs });
      }
    }
  }
  for (const day of days) {
    day.jobs.sort((a, b) => b.rows_written - a.rows_written || b.rows_read - a.rows_read);
    day.attributed = day.hours > 0 && usageKeys.every(key =>
      day[key] === day.jobs.reduce((n, job) => n + job[key], 0));
  }
  return days;
}

function intakeSummary(lane, source, event) {
  const value = event.intake;
  if (!value || typeof value !== "object") return null;
  if (lane === "curation" && source === "pipeline") {
    const keys = ["titles", "selected", "body_requests", "approved", "excluded", "skipped", "review",
      "unavailable", "deferred", "published", "paused_galleries", "image_demand",
      "image_requests_budget_used", "images_seen", "image_no_budget", "image_partial_budget",
      "image_only_no_budget", "review_incomplete_images"];
    if (keys.some(key => !Number.isSafeInteger(value[key]) || value[key] < 0 || value[key] > 480) ||
        value.paused_galleries > 2 || value.body_requests > 32 || value.selected > Math.min(16, value.titles) ||
        ["approved", "excluded", "skipped", "review", "unavailable", "deferred"]
          .reduce((sum, key) => sum + value[key], 0) > value.body_requests ||
        value.image_demand > 4 * value.body_requests ||
        value.image_no_budget + value.image_partial_budget > value.body_requests ||
        value.images_seen > value.image_requests_budget_used ||
        value.image_requests_budget_used > Math.min(32, value.image_demand) ||
        value.image_only_no_budget > value.image_no_budget || value.review_incomplete_images > value.review) return null;
    return Object.fromEntries(keys.map(key => [key, value[key]]));
  }
  if (lane === "game" && ["inven", "thisisgame", "gameinsight", "gamemeca"].includes(source)) {
    const keys = ["direct", "no_evidence", "failed", "decisions", "included"];
    if (!["success", "partial"].includes(value.listing) ||
        keys.some(key => !Number.isSafeInteger(value[key]) || value[key] < 0 || value[key] > 96) ||
        value.direct + value.no_evidence > 16 || value.included > value.decisions || value.decisions > 40) return null;
    return { ...Object.fromEntries(keys.map(key => [key, value[key]])),
      listing: value.listing, listing_success_at: iso(event.listing_success_at) };
  }
  const game = lane === "game" && source === "pipeline";
  if (!game && (lane !== "ai" || ["pipeline", "history"].includes(source) ||
      !["success", "failure", "partial", "deferred"].includes(value.listing))) return null;
  const counts = game ? ["decisions", "included", "review", "duplicates", "evaluated_before", "variants"]
    : ["decisions", "included", "listed", "bodies", "incomplete", "held"];
  if (game && Object.hasOwn(value, "unverified_links")) counts.push("unverified_links");
  if (counts.some(key => !Number.isSafeInteger(value[key]) || value[key] < 0 ||
      value[key] > (key === "listed" ? 100_000 : 10_000)) || value.included > value.decisions) return null;
  const sample = Object.fromEntries(counts.map(key => [key, value[key]]));
  if (game) {
    if (value.review + value.included + value.duplicates > value.decisions) return null;
  } else {
    sample.listing = value.listing;
    sample.listing_success_at = iso(event.listing_success_at);
  }
  return sample;
}

function hotScan(lane, source, event) {
  const allowed = lane === "dc" ? sources : lane === "fm"
    ? ["fmkorea-bayern-board", "fmkorea-best-bayern-search", "fmkorea-best-munich-search"] : [];
  if (!allowed.includes(source) || !event.scan) return null;
  const { reason, pages, posts, target, oldest } = event.scan;
  const stops = event.status === "success" ? ["lookback", "end"]
    : event.status === "partial" ? ["time", "pages"] : event.status === "failure" ? ["timeout"] : [];
  if (!stops.includes(reason) || !Number.isSafeInteger(pages) || pages < 0 || pages > 1000 ||
      !Number.isSafeInteger(posts) || posts < 0 || posts > 100000 ||
      (!pages && (posts || reason !== "timeout"))) return null;
  const scan = { reason, pages, posts };
  if (Number.isSafeInteger(target) && target > 0 && target <= 1440) scan.target = target;
  if (event.status === "partial" && Number.isSafeInteger(oldest) && oldest >= 0 && oldest <= 1440) scan.oldest = oldest;
  return scan;
}

function clocks(row) {
  const { states } = row;
  const events = [];
  for (const [source, event] of Object.entries(states)) {
    if (source === "_usage") continue;
    if (!/^[a-z0-9_-]{1,64}$/u.test(source) || !["success", "failure", "critical", "deferred", "partial"].includes(event?.status)) continue;
    const progress = {};
    const scan = hotScan(row.lane, source, event);
    if (scan) progress.scan = scan;
    const intake = intakeSummary(row.lane, source, event);
    if (intake) progress.intake = intake;
    if (row.lane === "ai" && source === "history" &&
        Number.isSafeInteger(event.reports) && event.reports >= 0 && event.reports <= 3) {
      progress.reports = event.reports;
    }
    if (row.lane === "finalize" && sources.includes(source)) {
      const { open_gaps, unchecked_ids, id_window } = event;
      if ([open_gaps, unchecked_ids, id_window].every(Number.isSafeInteger) &&
          open_gaps >= 0 && open_gaps <= unchecked_ids && unchecked_ids < id_window && id_window <= 4096 &&
          Boolean(open_gaps) === Boolean(unchecked_ids)) {
        Object.assign(progress, { open_gaps, unchecked_ids, id_window });
        if (Number.isSafeInteger(event.seen_in_gaps) && event.seen_in_gaps >= 0 && event.seen_in_gaps <= unchecked_ids) {
          progress.seen_in_gaps = event.seen_in_gaps;
        }
      }
      for (const key of ["intervals", "unordered"]) {
        if (Number.isSafeInteger(event[key]) && event[key] >= 0 && event[key] <= 10000) progress[key] = event[key];
      }
    }
    events.push({ source, status: event.status, at: iso(event.at), ...progress,
      success_at: iso(event.success_at), problem_at: iso(event.problem_at) });
  }
  return { lane: row.lane, at: iso(row.sampled_at), events };
}

// Mirror the unattended retry gate in storage._pending_current. A URL on
// the current listing has a separate, higher priority path. Do not turn
// this operator sample into scans across the full queue and decisions.
function retries(kind) {
  return `(SELECT json_group_array(bucket) FROM (
    SELECT CASE
              WHEN EXISTS (SELECT 1 FROM posts p WHERE p.archive_key='ai-practice'
                           AND p.canonical_post_key='ai-practice:'||q.item_id)
                OR EXISTS (SELECT 1 FROM ai_practice_candidates c WHERE c.item_id=q.item_id AND
                    (c.post_id IS NOT NULL OR NOT CASE WHEN json_valid(q.descriptor_json)
                      THEN coalesce(json_type(q.descriptor_json,'$.metadata.followup_cursor')='object',0) ELSE 0 END))
              THEN 0
              WHEN (q.work_kind='recent' AND (q.discovered_at>=strftime('%Y-%m-%dT%H:%M:%SZ','now','-14 days')
                     OR (q.status='pending' AND q.last_error IS NULL
                         AND q.last_attempt_at>=strftime('%Y-%m-%dT%H:%M:%SZ','now','-14 days')))) OR CASE WHEN json_valid(q.descriptor_json)
                     THEN json_type(q.descriptor_json,'$.metadata.followup_cursor')='object' ELSE 0 END
              THEN CASE WHEN q.next_attempt_at IS NULL OR julianday(q.next_attempt_at)<=julianday('now')
                THEN 1 ELSE 2 END
              ELSE 3 END AS bucket
      FROM ai_practice_queue q INDEXED BY idx_ai_queue_pick
      WHERE q.source_key=s.source_key AND q.work_kind='${kind}' AND coalesce(q.last_attempt_at,'')>''
        AND ${queueEligible} AND q.status IN ('pending','retry','blocked','oversized')
      ORDER BY coalesce(q.last_attempt_at,'') DESC,q.discovered_at DESC,q.item_id DESC LIMIT 51
    )) AS ${kind}_buckets`;
}

function attempts({ recent_buckets, backfill_buckets, ...row }) {
  const groups = [recent_buckets, backfill_buckets].map(value => JSON.parse(value));
  const sampled = groups.flatMap(group => group.slice(0, 50));
  return { ...row, retry_at: iso(row.retry_at),
    retry_ready: sampled.filter(n => n === 1).length,
    retry_waiting: sampled.filter(n => n === 2).length,
    retry_held: sampled.filter(n => n === 3).length,
    retry_truncated: groups.some(group => group.length > 50) };
}

// Count both storage formats once. An item explicitly postponed by the
// collector must not make an idle queue appear several hours behind.
function curationWindow(stage) {
  const grouped = stage === "title" ? `UNION ALL
    SELECT CASE WHEN e.type='array' THEN unixepoch(json_extract(e.value,'$[0]')) END
    FROM dc_pending_titles b CROSS JOIN json_each(b.entries) e WHERE b.source_key=s.source_key` : "";
  return `(SELECT json_array(count(*), count(due), count(*) FILTER (WHERE due<=unixepoch('now')),
    min(due) FILTER (WHERE due<=unixepoch('now')), min(due) FILTER (WHERE due>unixepoch('now')))
    FROM (SELECT unixepoch(q.available_at) AS due FROM dc_curation_queue q INDEXED BY idx_dc_curation_pending
      WHERE q.source_key=s.source_key AND q.stage='${stage}' AND q.payload IS NOT NULL
      ${grouped} LIMIT 501)) AS ${stage}`;
}

function curationQueue(row) {
  const out = { source_key: row.source_key, covered_at: row.covered_at };
  const queue = { ready: 0, delayed: 0, unknown: 0, oldest_at: null, next_at: null, sampled: false };
  let oldest = Infinity, next = Infinity;
  for (const key of stages) {
    const [count, dated, ready, first, future] = JSON.parse(row[key]);
    out[key] = count;
    queue.sampled ||= count > 500;
    queue.ready += ready;
    queue.delayed += dated - ready;
    queue.unknown += count - dated;
    if (Number.isSafeInteger(first)) oldest = Math.min(oldest, first);
    if (Number.isSafeInteger(future)) next = Math.min(next, future);
  }
  if (Number.isFinite(oldest)) queue.oldest_at = new Date(oldest * 1000).toISOString();
  if (Number.isFinite(next)) queue.next_at = new Date(next * 1000).toISOString();
  return { ...out, queue };
}

// Only the active window is sampled here. 51 and 501 mean "more than 50/500".
// No COUNT over the history of posts, evaluations, manifests or queue items.
const queries = [
  `SELECT hour_utc,size_bytes,rows_read,rows_written,runs,sampled_at FROM operations_hourly ORDER BY hour_utc`,
  `SELECT lane,sampled_at,state_json FROM operations_lanes`,
  `SELECT utc_day,rows_read,rows_written,sampled_at FROM operations_account ORDER BY utc_day DESC`,
  `SELECT mode,revision,(SELECT count(*) FROM archive_rank_groups WHERE needs_work=1) AS waiting,
    (SELECT count(*) FROM json_each(groups_json)) AS groups_count FROM archive_rank_state WHERE id=1`,
  `SELECT s.source_key,
    (SELECT newest_created_at FROM coverage_intervals c WHERE c.source_key=s.source_key
      ORDER BY newest_post_id DESC LIMIT 1) AS covered_at,
    ${stages.map(curationWindow).join(",")}
    FROM sources s WHERE s.source_key IN ('${sources.join("','")}') ORDER BY s.source_key DESC`,
  `SELECT s.source_key,s.board_name AS name,c.last_success_at,c.last_attempt_at,c.last_status,
    CASE WHEN json_valid(d.scope_json) THEN json_extract(d.scope_json,'$.blocked_until') END AS retry_at,
    (SELECT count(*) FROM (SELECT 1 FROM ai_practice_queue q INDEXED BY idx_ai_queue_pick
      WHERE q.source_key=s.source_key AND q.work_kind='recent' AND coalesce(q.last_attempt_at,'')=''
        AND q.discovered_at>=strftime('%Y-%m-%dT%H:%M:%SZ','now','-14 days') AND ${queueEligible}
        AND q.status IN ('pending','retry','blocked','oversized') LIMIT 51)) AS recent,
    ${retries("recent")}, ${retries("backfill")}
    FROM sources s LEFT JOIN ai_practice_source_state c ON c.source_key=s.source_key
    LEFT JOIN ai_practice_discovery_state d ON d.source_key=s.source_key AND d.lane='recent'
    WHERE s.archive_key='ai-practice' ORDER BY s.source_key`,
  `SELECT coalesce(sum(item_count-registration_offset),0) AS entries,count(*) AS manifests
    FROM (SELECT registration_offset,item_count FROM ai_practice_discovery_manifests
          WHERE manifest_id GLOB 'live:*' AND status='pending' AND lane='recent'
            AND registration_offset<item_count LIMIT 101)`,
  `SELECT family,enabled,archived_rows,secondary_bytes,checked_at,
    CASE WHEN through_id IS NOT NULL AND after_id>=through_id THEN 1 ELSE 0 END AS finished
    FROM collector_history_cursor ORDER BY family`,
];

export async function onRequest(context) {
  let identity;
  try {
    if (context.request.method !== "GET") return reply({ error: "조회만 지원합니다." }, 405);
    identity = await resolveAuthIdentity(context.request, context.env);
    if (identity.state !== "admin" || !identity.capabilities?.manage_rules) {
      return reply({ error: "관리자 로그인이 필요합니다." }, 401, identity.cookies_to_clear);
    }
    const db = context.env.DB;
    const batch = await db.batch(queries.map(sql => db.prepare(sql)));
    if (batch.length !== queries.length || batch.some(r => !Array.isArray(r?.results) || r.success === false)) {
      throw new Error("Incomplete operations snapshot");
    }
    const [hourly, lanes, account, [rank], dc, ai, [registration], history] = batch.map(r => r.results);
    const now = Date.now();
    const utcDay = new Date(now).toISOString().slice(0, 10);
    const hour = Math.floor(now / 3600000);
    const parsed = lanes.map(row => ({ ...row, states: JSON.parse(row.state_json) }));
    const usage_days = usageDays(hourly, parsed, hour);
    const { rows_read, rows_written, runs } = usage_days[0];
    const usage = { rows_read, rows_written, runs };
    let baseline = null;
    let previous = null;
    for (const item of hourly) {
      if (item.hour_utc > hour || item.hour_utc <= hour - 192) continue;
      if (item.size_bytes > 0) {
        // A large one-off reduction would otherwise mask growth for eight days.
        if (!baseline || previous - item.size_bytes >= 1_000_000) baseline = item;
        previous = item.size_bytes;
      }
    }
    const size = Number(batch[0].meta?.size_after);
    const days = baseline && (now - Date.parse(baseline.sampled_at)) / 86400000;
    const trend = days >= 1 / 24 && size > 0 && previous - size < 1_000_000 ? {
      since: baseline.sampled_at, bytes_per_day: Math.round((size - baseline.size_bytes) / days),
    } : null;
    return reply({ as_of: new Date(now).toISOString(), utc_day: utcDay, limits,
      size_bytes: size > 0 ? size : null, trend, usage, account: account.filter(r =>
        r.utc_day <= utcDay && Date.parse(r.utc_day) >= Date.parse(utcDay) - 7 * 86400000),
      rank: rank || null, lanes: parsed.map(clocks), dc: dc.map(curationQueue), registration, history, usage_days,
      ai: ai.map(attempts),
    }, 200, identity.cookies_to_clear);
  } catch (error) {
    return reply({ error: "운영 현황을 불러오지 못했습니다." },
      error instanceof AuthConfigurationError ? 503 : 500, identity?.cookies_to_clear);
  }
}
