"""Small, rotating, best-effort admin metrics. Never persist runner output."""
from __future__ import annotations

import json
import os
import re
from datetime import datetime, timezone

from crawler.collection_health import (
    AI_SOURCES, HOT_TIME_STOPS, NORMAL_BUDGET_ERRORS, community_phases, content_hold, result_health,
)
from crawler.d1 import D1Client, _read_account_daily_usage

# One row per UTC hour across *all* clients. Concurrent collectors increment
# the same bucket inside SQLite. The bucket is reused after eight days.
_HOURLY = """
INSERT INTO operations_hourly(slot,hour_utc,size_bytes,rows_read,rows_written,runs,sampled_at)
VALUES (?,?,?,?,?,1,?)
ON CONFLICT(slot) DO UPDATE SET
 hour_utc=excluded.hour_utc,
 size_bytes=CASE WHEN hour_utc=excluded.hour_utc AND (sampled_at>excluded.sampled_at OR excluded.size_bytes IS NULL)
                 THEN size_bytes ELSE excluded.size_bytes END,
 rows_read=excluded.rows_read+CASE WHEN hour_utc=excluded.hour_utc THEN rows_read ELSE 0 END,
 rows_written=excluded.rows_written+CASE WHEN hour_utc=excluded.hour_utc THEN rows_written ELSE 0 END,
 runs=1+CASE WHEN hour_utc=excluded.hour_utc THEN runs ELSE 0 END,
 sampled_at=max(sampled_at,excluded.sampled_at)
WHERE hour_utc<=excluded.hour_utc"""
# Keep [UTC day, reads, writes, runs] in eight slots per client. These
# counters share the health write. An out-of-order completion may add its
# cost, but cannot rewind a source clock or replace a newer rotation.
_LANE = """
INSERT INTO operations_lanes(lane,sampled_at,state_json)
VALUES (?1,?2,json_set(?3,?4,json_array(?5,?6,?7,1)))
ON CONFLICT(lane) DO UPDATE SET
 sampled_at=max(sampled_at,excluded.sampled_at),
 state_json=json_set(
   CASE WHEN sampled_at<=excluded.sampled_at THEN json_patch(state_json,?3) ELSE state_json END,
   ?4, json(CASE WHEN json_extract(state_json,?4||'[0]')=?5
                 THEN json_array(?5,?6+json_extract(state_json,?4||'[1]'),
                                     ?7+json_extract(state_json,?4||'[2]'),
                                     1+json_extract(state_json,?4||'[3]'))
                 ELSE json_array(?5,?6,?7,1) END))
WHERE coalesce(json_extract(state_json,?4||'[0]'),'')<=?5"""
_ACCOUNT = """
INSERT INTO operations_account(slot,utc_day,rows_read,rows_written,sampled_at) VALUES (?,?,?,?,?)
ON CONFLICT(slot) DO UPDATE SET utc_day=excluded.utc_day, rows_read=excluded.rows_read,
 rows_written=excluded.rows_written, sampled_at=excluded.sampled_at
WHERE utc_day<excluded.utc_day OR (utc_day=excluded.utc_day AND sampled_at<=excluded.sampled_at
  AND rows_read<=excluded.rows_read AND rows_written<=excluded.rows_written)"""

_SOURCES = {
    'dc': {'dcinside-singularity', 'dcinside-ai-utilize', 'dcinside-zeus-pride'},
    'fm': {'fmkorea-best-munich-search', 'fmkorea-bayern-board', 'fmkorea-best-bayern-search'},
    'ai': AI_SOURCES,
    'game': {'gamemeca', 'inven', 'thisisgame', 'gameinsight'},
    'curation': set(),
}


def _ai_intake(result, source):
    """Keep separate counts for listings, individual bodies and editorial decisions."""
    listing = {'ok': 'success', 'empty': 'success', 'partial': 'partial', 'failed': 'failure',
               'deferred': 'deferred'}.get(source.get('discovery_status'))
    listed = source.get('items')
    if not listing or type(listed) is not int or not 0 <= listed <= 100_000:
        return None
    pages = source.get('pages', [])
    if listing == 'success':
        if not any(p.get('status') in {'ok', 'empty'} and not p.get('scope', {}).get('aggregate_view')
                   for p in pages):
            listing = 'deferred'
        elif any(p.get('status') not in {'ok', 'empty'} or p.get('scope', {}).get('failures') for p in pages):
            listing = 'partial'
    name = source['source']
    counts = dict(listing=listing, listed=listed, bodies=0, incomplete=0, held=0,
                  decisions=0, included=0)
    for fetch in result['discovery'].get('fetches', []):
        if fetch.get('source') != name:
            continue
        status = fetch.get('status')
        if status in {'ok', 'cached'}:
            counts['bodies'] += 1
        elif status in {'budget', 'deferred_budget', 'deferred_rate_limit'} or content_hold(fetch) or (
                status == 'partial' and fetch.get('error') in NORMAL_BUDGET_ERRORS):
            counts['held'] += 1
        else:
            counts['incomplete'] += 1
    for item in result.get('items', []):
        if item.get('source') == name and item.get('decision') in {'include', 'exclude', 'review'}:
            counts['decisions'] += 1
            counts['included'] += int(item['decision'] == 'include')
    return counts


def _game_intake(result):
    if result.get('status') != 'completed' or type(result.get('decision_count')) is not int:
        return None
    counts = {name: result.get(key, 0) for name, key in {
        'decisions': 'decision_count', 'included': 'included_count', 'review': 'review_count',
        'duplicates': 'duplicate_count', 'variants': 'display_variant_count',
        'evaluated_before': 'already_evaluated_count',
        'unverified_links': 'unverified_link_count',
    }.items()}
    if all(type(n) is int and 0 <= n <= 10_000 for n in counts.values()):
        return counts
    return None


def _article_intake(row, listing):
    if not isinstance(row, dict) or listing not in ('success', 'partial'):
        return None
    keys = ('direct', 'no_evidence', 'failed', 'decisions', 'included')
    if any(type(row.get(k)) is not int or not 0 <= row[k] <= 96 for k in keys):
        return None
    if (row['direct'] + row['no_evidence'] > 16
            or not row['included'] <= row['decisions'] <= 40):
        return None
    return {'listing': listing, **{k: row[k] for k in keys}}


def _curation_intake(result):
    # Title selection and the later body decision are separate. Recovery
    # can publish an earlier approval before the first new body request.
    stats = result.get('counts')
    if result.get('status') != 'completed' or not isinstance(stats, dict):
        return None
    keys = ('titles', 'selected', 'body_requests', 'approved', 'excluded', 'skipped', 'review',
            'unavailable', 'deferred', 'published', 'paused_galleries', 'image_demand',
            'image_requests_budget_used', 'images_seen', 'image_no_budget', 'image_partial_budget',
            'image_only_no_budget', 'review_incomplete_images')
    counts = {key: stats.get(key, 0) for key in keys}
    if any(type(n) is not int or not 0 <= n <= 480 for n in counts.values()):
        return None
    outcomes = sum(counts[k] for k in ('approved', 'excluded', 'skipped', 'review', 'unavailable', 'deferred'))
    if (counts['paused_galleries'] > 2 or not outcomes <= counts['body_requests'] <= 32
            or counts['selected'] > min(16, counts['titles'])
            or counts['image_demand'] > 4 * counts['body_requests']
            or counts['image_no_budget'] + counts['image_partial_budget'] > counts['body_requests']
            or not counts['images_seen'] <= counts['image_requests_budget_used'] <= min(32, counts['image_demand'])
            or counts['image_only_no_budget'] > counts['image_no_budget']
            or counts['review_incomplete_images'] > counts['review']):
        return None
    return counts


def _hot_scan(row, lane):
    """Summarize a single recent-list pass without retaining errors, links or IDs."""
    phases = community_phases(row, lane)
    if row.get('mode') != 'hot' or len(phases) != 1:
        return None
    phase = phases[0]
    if (phase.get('run_type') != ('fmkorea_hot' if lane == 'fm' else 'hot_scan')
            or row.get('status') not in ('completed', 'partial', 'failed')
            or phase.get('status') != row['status']):
        return None
    pages, posts = phase.get('scanned_pages'), phase.get('scanned_posts')
    if (type(pages) is not int or not 0 <= pages <= 1000 or type(posts) is not int
            or not 0 <= posts <= 100_000 or (not pages and posts)):
        return None
    stop = phase.get('stop_reason')
    if not isinstance(stop, str) or any(row.get(k) for k in (
            'blocked_reason', 'persistence_error', 'persistence_warnings')):
        return None
    if row['status'] == 'failed':
        if row.get('error') != stop or not stop.startswith(('Timed out while requesting ', 'Chrome timed out while requesting ')):
            return None
        reason = 'timeout'
    elif row.get('error') or not pages:
        return None
    elif row['status'] == 'completed':
        reason = {'lookback_reached': 'lookback', 'feed_end_reached': 'end', 'feed_exhausted': 'end'}.get(stop)
    else:
        reason = 'time' if stop in HOT_TIME_STOPS else {'page_limit': 'pages'}.get(stop)
    if not reason:
        return None

    def minutes_before_start(stamp, low, high):
        try:
            age = (datetime.fromisoformat(row.get('cycle_started_at')) - datetime.fromisoformat(stamp))
        except (ValueError, TypeError):
            return None
        minutes = int(age.total_seconds() // 60)
        return minutes if low <= minutes <= high else None

    # Explicit nulls clear optional values when json_patch merges consecutive runs.
    return {'reason': reason, 'pages': pages, 'posts': posts,
            'target': minutes_before_start(row.get('hot_cutoff'), 1, 1440),
            'oldest': minutes_before_start(phase.get('oldest_seen_at'), 0, 1440)
            if row['status'] == 'partial' else None}


def _state(result, lane, timestamp):
    group = 'dc' if lane == 'finalize' else lane
    if group == 'curation':
        health = {'pipeline': 'success' if result.get('status') == 'completed' else 'failure'}
        curation = _curation_intake(result)
        if curation and curation['paused_galleries']:
            health['pipeline'] = 'partial'
    else:
        health = result_health(result, group)
    article_counts = {}
    if lane == 'game':
        for name in result.get('incomplete_sites', []):
            if name in _SOURCES['game'] and health.get('source:' + name) == 'success':
                health['source:' + name] = 'partial'
        sites = result.get('article_access')
        if isinstance(sites, dict):
            for name in _SOURCES['game']:
                key = 'source:' + name
                counts = _article_intake(sites.get(name), health.get(key))
                if counts:
                    article_counts[name] = counts
                    if counts['no_evidence'] or counts['failed']:
                        health[key] = 'partial'
    if result.get('status') == 'failed':
        health['pipeline'] = 'failure'
    elif result.get('status') == 'partial' or any(v in ('critical', 'failure', 'partial') for v in health.values()):
        health['pipeline'] = 'partial' if health['pipeline'] == 'success' else health['pipeline']
    # json_patch should retain the last real outcome while another AI
    # source runs on its own six-hour clock (or waits for Retry-After).
    idle = {row.get('source') for row in (result.get('discovery') or {}).get('sources', [])
            if row.get('status') == 'not_due' and not row.get('pages')}
    attempts = {row.get('source'): row for row in (result.get('discovery') or {}).get('sources', [])
                if row.get('source') in AI_SOURCES} if lane == 'ai' else {}
    phases = {row.get('target'): row for row in result.get('results', [])} if lane == 'finalize' else {}
    hot = {}
    if lane in ('fm', 'dc'):
        for row in result.get('results', []):
            source = row.get('target') or row.get('source_key')
            if source in _SOURCES[lane]:
                hot[source] = row
    state = {}
    for name, value in health.items():
        key = name.removeprefix('source:')
        if name != 'pipeline' and key not in _SOURCES[group]:
            continue
        if lane == 'ai' and key in idle and value == 'deferred':
            continue
        item = {'status': value, 'at': timestamp}
        if key in hot:
            item['scan'] = scan = _hot_scan(hot[key], lane)
            if scan and scan['reason'] in ('time', 'pages'):
                value = item['status'] = 'partial'
        if key in attempts:
            source = attempts[key]
            item['intake'] = intake = _ai_intake(result, source)
            if intake and intake['listing'] == 'success':
                item['listing_success_at'] = timestamp
            if value == 'failure' and source.get('status') == 'partial':
                value = item['status'] = 'partial'
        if lane == 'game' and key == 'pipeline':
            item['intake'] = _game_intake(result)
        elif lane == 'game':
            item['intake'] = article_counts.get(key)
            if key in article_counts and article_counts[key]['listing'] == 'success':
                item['listing_success_at'] = timestamp
        if lane == 'curation' and key == 'pipeline':
            item['intake'] = curation
        if key in phases:
            row = phases[key]
            tracked = [p for p in row.get('phases', []) if p.get('run_type') == 'finalize_recent']
            # Clear the prior counts if this attempt stopped before scanning.
            item.update(intervals=None, unordered=None, id_window=None, open_gaps=None,
                        unchecked_ids=None, seen_in_gaps=None)
            coverage = row.get('recent_coverage')
            if (isinstance(coverage, dict) and row.get('status') in ('completed', 'partial')
                    and not row.get('persistence_error')):
                bounds = [coverage.get(k) for k in ('open_gaps', 'unchecked_ids', 'id_window')]
                if (all(type(n) is int for n in bounds) and 0 <= bounds[0] <= bounds[1] < bounds[2] <= 4096
                        and bool(bounds[0]) == bool(bounds[1])):
                    item.update(open_gaps=bounds[0], unchecked_ids=bounds[1], id_window=bounds[2])
                    seen = coverage.get('seen_in_gaps')
                    if type(seen) is int and 0 <= seen <= bounds[1]:
                        item['seen_in_gaps'] = seen
            if tracked:
                phase = tracked[0]
                committed = phase.get('committed_intervals', 0)
                if type(committed) is int and 0 <= committed <= 10000:
                    item['intervals'] = committed
                item['unordered'] = len(set(phase.get('unordered_pages', [])))
                if (row.get('status') == 'partial' and (item['intervals'] or item['unordered'])
                        and not any(row.get(k) for k in ('error', 'persistence_error', 'persistence_warnings'))
                        and all(p.get('status') in {'completed', 'partial', 'skipped'}
                                for p in row.get('phases', []))):
                    value = item['status'] = 'partial'
        # json_patch keeps the previous success on failure/deferral.
        if value == 'success':
            item['success_at'] = timestamp
        elif value in ('failure', 'critical', 'partial'):
            item['problem_at'] = timestamp
        state[key] = item
    if (lane in ('dc', 'fm', 'finalize') and health['pipeline'] in {'deferred', 'success'}
            and any(event['status'] == 'partial' for event in state.values())):
        state['pipeline'] = {'status': 'partial', 'at': timestamp, 'problem_at': timestamp}
    return state


def _row_counts(summary):
    if not isinstance(summary, dict):
        return (0, 0)
    read, written = summary.get('rows_read'), summary.get('rows_written')
    if type(read) is not int or type(written) is not int or not (
            0 <= read <= 5_000_000 and 0 <= written <= 100_000):
        return (0, 0)
    return read, written


def pass_schema_cost(group, summary):
    """Carry just two counters into the next Actions step of this job."""
    path = os.environ.get('GITHUB_ENV')
    if not path or os.environ.get('GITHUB_ACTIONS') != 'true' or group not in ('crawler', 'game'):
        return
    read, written = _row_counts(summary)
    try:
        with open(path, 'a', encoding='utf-8') as stream:
            stream.write(f'TC_D1_SCHEMA_ROWS={group},{read},{written}\n')
    except OSError:
        # A reporting problem cannot change the outcome of the schema check.
        import sys
        print('Schema cost sample unavailable', file=sys.stderr)


def _schema_cost(lane):
    if os.environ.get('GITHUB_ACTIONS') == 'true':
        # Community topics run in another step of the game job. Never
        # charge them for the game preflight a second time.
        group = {'dc': 'crawler', 'finalize': 'crawler', 'fm': 'crawler', 'game': 'game'}.get(lane)
        match = re.fullmatch(r'(crawler|game),([0-9]{1,7}),([0-9]{1,6})', os.getenv('TC_D1_SCHEMA_ROWS', ''))
        if match and match[1] == group:
            return _row_counts({'rows_read': int(match[2]), 'rows_written': int(match[3])})
    return (0, 0)


def statements(lane, result, usage, size_bytes, now, *, history=None, schema_rows=(0, 0)):
    if lane not in (*_SOURCES, 'finalize', 'topics'):
        raise ValueError('Unknown operations lane')
    hour = int(now.timestamp()) // 3600
    stamp = now.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    cost_path = f'$._usage.{lane}.d{(hour // 24) % 8}'
    rank = result.get('archive_rank_maintenance') if lane in ('dc', 'finalize', 'fm', 'game', 'ai') else None
    if lane == 'topics':
        # Same hourly workflow, distinct D1 client. Only patch the topics
        # event. This step must never overwrite the news collector's health.
        lane = 'game'
        status = {'completed': 'success', 'partial': 'partial'}.get(result.get('status'), 'failure')
        clock = 'success_at' if status == 'success' else 'problem_at'
        state = {'topics': {'at': stamp, 'status': status, clock: stamp}}
    else:
        state = _state(result, lane, stamp)
    # The schema step and the short-timeout rank worker have independent
    # clients. The runner's own result.d1_usage is already in usage.
    rank_read, rank_written = _row_counts(rank.get('d1_usage') if isinstance(rank, dict) else None)
    read = usage['rows_read'] + schema_rows[0] + rank_read
    written = usage['rows_written'] + schema_rows[1] + rank_written
    if (lane == 'ai' and isinstance(history, dict)
            and history.get('status') in ('success', 'failure', 'partial', 'deferred')):
        event = {'status': history['status'], 'at': stamp, 'reports': None}
        if type(history.get('reports')) is int and 0 <= history['reports'] <= 3:
            event['reports'] = history['reports']
        if event['status'] == 'success':
            event['success_at'] = stamp
        elif event['status'] != 'deferred':
            event['problem_at'] = stamp
        state['history'] = event
        if all(type(history.get(key)) is int and history[key] >= 0 for key in ('rows_read', 'rows_written')):
            read += history['rows_read']
            written += history['rows_written']
    return [
        (_HOURLY, [hour % 192, hour, size_bytes, read, written, stamp]),
        (_LANE, [lane, stamp, json.dumps(state, separators=(',', ':')),
                 cost_path, stamp[:10], read, written]),
    ]


def record_run(client, result, lane, *, history=None):
    """Record completed client work, excluding these two control writes.

    No new retries, workflow credentials or external notifications. When the
    database is unavailable, never mask a failure or interrupt collection.
    """
    if not isinstance(client, D1Client):
        return
    try:
        usage = client.usage_summary()
        if usage['statement_count'] and not client.budget_status().get('stop_reason'):
            client.batch(statements(lane, result, usage, client.last_size_after, datetime.now(timezone.utc),
                                    history=history, schema_rows=_schema_cost(lane)),
                         label='operations')
    except Exception:
        import sys
        print('Operations sample unavailable', file=sys.stderr)


def record_account(client, analytics_token, day):
    """Optional local operator snapshot. Do not pass account tokens to Pages."""
    usage = _read_account_daily_usage(client.account_id, analytics_token, day.isoformat())
    stamp = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    client.execute(_ACCOUNT, [day.toordinal() % 8, usage['utc_day'], usage['rows_read'],
                              usage['rows_written'], stamp], label='operations')
    return usage
