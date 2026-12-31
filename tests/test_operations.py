from __future__ import annotations

import contextlib
import io
import json
import os
import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from crawler.d1 import D1Client
from crawler.operations import _schema_cost, pass_schema_cost, record_account, record_run, statements

ROOT = Path(__file__).resolve().parents[1]
START = datetime(2026, 12, 12, 23, 50, tzinfo=timezone.utc)


class OperationsTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        sql = (ROOT / 'cloudflare/migrations/028_operations.sql').read_text(encoding='utf-8')
        self.db.executescript(sql)
        self.db.executescript(sql)
        self.client = D1Client('test', 'db', 'inert-key')

    def add(self, minutes=0, lane='game', result=None, size=8192):
        result = result or {'status': 'completed', 'observed_sites': ['inven']}
        for sql, args in statements(lane, result, {'rows_read': 223, 'rows_written': 21},
                                    size, START + timedelta(minutes=minutes)):
            self.db.execute(sql, args)

    def state(self, lane):
        return json.loads(self.db.execute('SELECT state_json FROM operations_lanes WHERE lane=?', [lane]).fetchone()[0])

    def test_day_ends_keep_only_replaced_final_hours_without_per_run_writes(self):
        sql = (ROOT / 'cloudflare/migrations/051_storage_days.sql').read_text(encoding='utf-8')
        self.add(0, size=1500)
        self.db.executescript(sql)
        self.db.executescript(sql)
        self.add(3, size=1800)
        self.add(2, size=1600)
        self.add(60)
        self.assertEqual(self.db.execute('SELECT count(*) FROM operations_day_ends').fetchone()[0], 0)
        before = self.db.total_changes
        self.add(8 * 1440)
        self.assertEqual(self.db.total_changes - before, 3)  # hour, lane and one saved sample
        self.assertEqual(self.db.execute('SELECT size_bytes,sampled_at FROM operations_day_ends').fetchall(),
                         [(1800, '2026-12-12T23:53:00Z')])
        before = self.db.total_changes
        self.add(8 * 1440 + 3)
        self.add(8 * 1440 + 60)
        self.assertEqual(self.db.total_changes - before, 4)
        self.add(4, size=2300)
        self.assertEqual(self.db.execute('SELECT size_bytes FROM operations_day_ends').fetchall(), [(1800,)])

    def test_day_end_ring_stops_at_32_and_ignores_absent_measurements(self):
        self.db.executescript((ROOT / 'cloudflare/migrations/051_storage_days.sql').read_text(encoding='utf-8'))
        for day in range(50):
            self.add(day * 1440, size=day + 5000)
        self.assertEqual(self.db.execute('SELECT count(*),min(size_bytes),max(size_bytes) FROM operations_day_ends')
                         .fetchone(), (32, 5010, 5041))
        self.db.execute('UPDATE operations_hourly SET size_bytes=NULL')
        self.add(50 * 1440)
        self.assertEqual(self.db.execute('SELECT count(*),min(size_bytes),max(size_bytes) FROM operations_day_ends')
                         .fetchone(), (32, 5010, 5041))

    def test_curation_counts_exclude_content_and_pause_retains_last_success(self):
        sample = dict(titles=255, selected=9, body_requests=26, image_demand=22,
                      image_requests_budget_used=22, images_seen=22, approved=20, published=21,
                      skipped=2, deferred=1, excluded=2, review=1, review_incomplete_images=1,
                      private_text='PRIVATE', input_tokens=12345)
        self.add(0, 'curation', {'status': 'completed', 'counts': sample})
        event = self.state('curation')['pipeline']
        self.assertEqual(event['status'], 'success')
        self.assertEqual(event['intake']['published'], 21)
        self.assertEqual(event['intake']['image_no_budget'], 0)
        self.assertNotIn('PRIVATE', json.dumps(event))
        self.assertNotIn('input_tokens', event['intake'])
        self.add(60, 'curation', {'status': 'completed', 'counts': {'paused_galleries': 1}})
        partial = self.state('curation')['pipeline']
        self.assertEqual(partial['success_at'], event['at'])
        self.assertEqual(partial['status'], 'partial')
        self.assertEqual(partial['problem_at'], partial['at'])
        self.assertEqual(partial['intake']['published'], 0)
        self.add(120, 'curation', {'status': 'failed', 'counts': sample})
        self.assertNotIn('intake', self.state('curation')['pipeline'])
        self.add(150, 'curation', {'status': 'completed', 'counts': {
            **sample, 'titles': 900, 'selected': 77, 'body_requests': 43}})
        self.assertEqual(self.state('curation')['pipeline']['intake']['selected'], 77)
        for key, value in [('selected', 256), ('image_demand', 105), ('review', 2),
                           ('images_seen', 23), ('paused_galleries', True), ('deferred', -1)]:
            self.add(180, 'curation', {'status': 'completed', 'counts': {**sample, key: value}})
            self.assertNotIn('intake', self.state('curation')['pipeline'])

    def test_additive_across_lanes_midnight_and_rotation(self):
        self.add()
        self.add(3, 'curation', {'status': 'completed'}, 16384)
        self.add(2)
        self.add(11)
        self.assertEqual(self.db.execute('SELECT size_bytes,rows_read,rows_written,runs '
                                         'FROM operations_hourly ORDER BY hour_utc').fetchall(),
                         [(16384, 669, 63, 3), (8192, 223, 21, 1)])
        for hour in range(2, 193):
            self.add(hour * 60)
        self.add(0)  # never replace a newer slot with a late sample
        self.assertEqual(self.db.execute('SELECT count(*),sum(rows_written) FROM operations_hourly').fetchone(),
                         (192, 192 * 21))

    def test_failures_retain_last_success_without_content_and_recover(self):
        self.add()
        self.add(5, 'game', {'status': 'completed', 'missing_sites': ['inven', 'untrusted_private'],
                             'error': 'sensitive content'})
        state = self.state('game')
        self.assertEqual(state['inven']['success_at'], '2026-12-12T23:50:00Z')
        self.assertEqual(state['inven']['status'], 'failure')
        self.assertEqual(state['pipeline']['status'], 'partial')
        self.assertNotIn('sensitive', str(state))
        self.assertNotIn('private', str(state))
        self.add(9)
        self.assertEqual(self.state('game')['inven']['problem_at'], '2026-12-12T23:55:00Z')
        self.assertEqual(self.state('game')['inven']['success_at'], '2026-12-12T23:59:00Z')

    def test_unfinished_news_list_retains_success_and_does_not_expose_warnings(self):
        self.add()
        self.add(3, 'game', {'status': 'completed', 'observed_sites': ['inven', 'gamemeca'],
                             'incomplete_sites': ['inven', 'gameinsight', 'private'],
                             'warnings': ['sensitive'], 'missing_sites': ['gameinsight'], 'decision_count': 0})
        state = self.state('game')
        self.assertEqual(state['pipeline']['status'], 'partial')
        self.assertEqual(state['inven']['status'], 'partial')
        self.assertEqual(state['inven']['success_at'], '2026-12-12T23:50:00Z')
        self.assertEqual(state['gamemeca']['status'], 'success')
        self.assertEqual(state['gameinsight']['status'], 'failure')
        self.assertNotIn('private', str(state))
        self.assertNotIn('sensitive', str(state))
        self.add(5)
        self.assertEqual(self.state('game')['inven']['status'], 'success')

    def test_news_detail_failures_keep_list_success_separate_and_remove_stale_counts(self):
        self.add()
        counts = dict(direct=1, no_evidence=2, failed=1, decisions=3, included=2, url="private")
        access = {"inven": counts, "thisisgame": dict(counts, no_evidence=0, failed=0),
                  "gameinsight": dict(counts, failed=True), "extra": counts}
        self.add(1, "game", {"status": "completed", "observed_sites": list(access),
                             "incomplete_sites": ["thisisgame"], "article_access": access})
        state = self.state("game")
        self.assertEqual(state["pipeline"]["status"], "partial")
        self.assertEqual(state["inven"]["status"], "partial")
        self.assertEqual(state["inven"]["intake"]["listing"], "success")
        self.assertEqual(state["inven"]["success_at"], "2026-12-12T23:50:00Z")
        self.assertEqual(state["inven"]["listing_success_at"], "2026-12-12T23:51:00Z")
        self.assertEqual(state["thisisgame"]["intake"]["listing"], "partial")
        self.assertNotIn("listing_success_at", state["thisisgame"])
        self.assertNotIn("intake", state["gameinsight"])
        self.assertNotIn("private", str(state))
        self.assertNotIn("extra", state)
        self.add(2, "game", {"status": "completed", "missing_sites": ["inven"], "article_access": access})
        self.assertNotIn("intake", self.state("game")["inven"])
        self.assertEqual(self.state("game")["inven"]["status"], "failure")

    def test_separate_clients_in_job_add_once_to_both_hour_and_day(self):
        # Based on a quiet FM run followed by a tail repack.
        schema = dict(rows_read=174, rows_written=0, labels={'unused': 'private metadata'})
        usage = dict(rows_read=425, rows_written=57, statement_count=10)
        result = dict(status='completed', d1_usage=usage, archive_rank_maintenance={
            'status': 'repacked', 'd1_usage': dict(rows_read=2816, rows_written=8, other='PRIVATE')})
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'github-env'
            with patch.dict(os.environ, {'GITHUB_ENV': str(path), 'GITHUB_ACTIONS': 'true'}):
                pass_schema_cost('crawler', schema)
                line = path.read_text(encoding='utf-8')
                self.assertEqual(line, 'TC_D1_SCHEMA_ROWS=crawler,174,0\n')
                os.environ['TC_D1_SCHEMA_ROWS'] = line.strip().split('=', 1)[1]
                for lane in ('dc', 'fm', 'finalize'):
                    self.assertEqual(_schema_cost(lane), (174, 0))
                for lane in ('ai', 'topics', 'game', 'curation'):
                    self.assertEqual(_schema_cost(lane), (0, 0))
                with patch.object(self.client, 'usage_summary', return_value=usage), patch.object(
                        self.client, 'batch') as batch:
                    record_run(self.client, result, 'fm')
                batch.assert_called_once()
                sql_pairs = batch.call_args.args[0]
                self.assertEqual(len(sql_pairs), 2)
                for sql, args in sql_pairs:
                    self.db.execute(sql, args)
        state = self.state('fm')
        self.assertEqual(list(state['_usage']['fm'].values())[0][1:], [3415, 65, 1])
        self.assertNotIn('PRIVATE', json.dumps(state))
        self.assertEqual(self.db.execute('SELECT rows_read,rows_written,runs FROM operations_hourly').fetchone(),
                         (3415, 65, 1))

    def test_job_usage_rejects_bad_or_unrelated_counters(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'actions-env'
            with patch.dict(os.environ, {'GITHUB_ENV': str(path), 'GITHUB_ACTIONS': 'false',
                                         'TC_D1_SCHEMA_ROWS': 'game,20,2'}):
                pass_schema_cost('game', dict(rows_read=20, rows_written=2))
                self.assertFalse(path.exists())
                self.assertEqual(_schema_cost('game'), (0, 0))
                os.environ['GITHUB_ACTIONS'] = 'true'
                pass_schema_cost('game', dict(rows_read=20, rows_written=2))
                self.assertEqual(path.read_text().strip(), 'TC_D1_SCHEMA_ROWS=game,20,2')
                self.assertEqual(_schema_cost('game'), (20, 2))
                self.assertEqual(_schema_cost('topics'), (0, 0))
                for value in ('game,30,1\nEXTRA=1', 'broken', 'game,-1,5', 'game,99,100001', 'game,1,'):
                    os.environ['TC_D1_SCHEMA_ROWS'] = value
                    self.assertEqual(_schema_cost('game'), (0, 0))
                os.environ['GITHUB_ENV'] = directory
                with contextlib.redirect_stderr(io.StringIO()):
                    pass_schema_cost('game', dict(rows_read=20, rows_written=2))
        for rank in (None, 'PRIVATE', {'d1_usage': {'rows_read': True, 'rows_written': 1}}):
            self.add(0, 'game', {'status': 'completed', 'archive_rank_maintenance': rank})
        self.add(0, 'topics', {'status': 'completed', 'archive_rank_maintenance': {
            'd1_usage': {'rows_read': 99, 'rows_written': 11}}})
        self.assertEqual(self.db.execute('SELECT rows_read,rows_written,runs FROM operations_hourly').fetchone(),
                         (892, 84, 4))

    def test_daily_cost_rotation_tracks_late_clients_without_rewinding_health(self):
        self.add(5)
        self.add(0, 'game', {'status': 'failed'})
        self.add(6, 'topics')
        self.add(10)
        state = self.state('game')
        self.assertEqual(state['pipeline']['status'], 'success')
        self.assertEqual(sorted(state['_usage']['game'].values()),
                         [['2026-12-12', 446, 42, 2], ['2026-12-13', 223, 21, 1]])
        self.assertEqual(list(state['_usage']['topics'].values()), [['2026-12-12', 223, 21, 1]])
        for day in range(2, 10):
            self.add(day * 1440)
        self.add(0)
        costs = sorted(self.state('game')['_usage']['game'].values())
        self.assertEqual(len(costs), 8)
        self.assertEqual(costs[0], ['2026-12-14', 223, 21, 1])
        self.assertEqual(costs[-1], ['2026-12-21', 223, 21, 1])
        with self.assertRaises(ValueError):
            self.add(1, 'game.d7')

    def test_fm_partial_scan_reports_observed_depth_without_advancing_success(self):
        key = 'fmkorea-bayern-board'
        phase = {'run_type': 'fmkorea_hot', 'status': 'completed', 'scanned_pages': 5,
                 'scanned_posts': 100, 'stop_reason': 'lookback_reached', 'extra': 'PRIVATE'}
        row = {'target': key, 'status': 'completed', 'mode': 'hot', 'phase': phase,
               'hot_cutoff': '2026-12-13T11:53:53Z', 'cycle_started_at': '2026-12-13T17:53:53Z'}
        result = {'status': 'completed', 'results': [row]}
        self.add(0, 'fm', result)
        before = self.state('fm')[key]
        self.assertEqual(before['scan']['reason'], 'lookback')
        phase.update(scanned_pages=17, scanned_posts=340, oldest_seen_at='2026-12-13T16:47:00Z',
                     stop_reason='request_timeout_budget', status='partial')
        row['status'] = 'partial'
        self.add(1, 'fm', result)
        state = self.state('fm')
        self.assertEqual(state[key]['status'], 'partial')
        self.assertEqual(state['pipeline']['status'], 'partial')
        self.assertEqual(state[key]['success_at'], before['success_at'])
        self.assertEqual(state[key]['problem_at'], state[key]['at'])
        self.assertEqual(state[key]['scan'], dict(reason='time', pages=17, posts=340, oldest=66, target=360))
        phase.update(status='completed', stop_reason='feed_end_reached')
        row['status'] = 'completed'
        self.add(2, 'fm', result)
        after = self.state('fm')[key]
        self.assertEqual(after['status'], 'success')
        self.assertEqual(after['scan'], dict(reason='end', pages=17, posts=340, target=360))
        self.assertEqual(after['problem_at'], state[key]['problem_at'])
        row.update(status='partial', persistence_warnings=['PRIVATE'])
        phase.update(status='partial', stop_reason='request_timeout_budget')
        self.add(3, 'fm', result)
        self.assertEqual(self.state('fm')[key]['status'], 'failure')
        self.assertNotIn('scan', self.state('fm')[key])
        self.assertNotIn('PRIVATE', str(self.state('fm')))

    def test_hot_scan_errors_keep_only_bounded_progress_and_do_not_leak_links(self):
        key = 'dcinside-singularity'
        phase = {'run_type': 'hot_scan', 'status': 'partial', 'scanned_pages': 7,
                 'scanned_posts': 320, 'stop_reason': 'hot_deadline', 'oldest_seen_at': 'PRIVATE'}
        row = {'target': key, 'status': 'partial', 'mode': 'hot', 'phases': [phase]}
        result = {'status': 'completed', 'results': [row]}
        self.add(0, 'dc', result)
        self.assertEqual(self.state('dc')[key]['status'], 'partial')
        self.assertEqual(self.state('dc')[key]['scan']['reason'], 'time')
        self.assertIsNone(self.state('dc')[key]['scan'].get('oldest'))
        for change in [dict(scanned_pages=True), dict(scanned_posts=-1), dict(scanned_pages=1001),
                       dict(scanned_pages=0), dict(stop_reason='PRIVATE')]:
            row['phases'] = [{**phase, **change}]
            self.add(1, 'dc', result)
            self.assertNotIn('scan', self.state('dc')[key])
        row.update(status='failed', error='Timed out while requesting https://PRIVATE', phases=[phase])
        phase.update(status='failed', stop_reason=row['error'], scanned_pages=0, scanned_posts=0)
        self.add(2, 'dc', result)
        event = self.state('dc')[key]
        self.assertEqual(event['status'], 'failure')
        self.assertEqual(event['scan'], dict(reason='timeout', pages=0, posts=0))
        self.assertNotIn('PRIVATE', str(event))
        row.update(status='cooldown', phases=[])
        self.add(3, 'dc', result)
        self.assertNotIn('scan', self.state('dc')[key])

    def test_ai_cooldown_and_partial_dc_are_independent(self):
        self.add(0, 'ai', {'status': 'partial', 'discovery': {'sources': [
            {'source': 'massgen', 'pages': [{'status': 'deferred'}]},
            {'source': 'hermes', 'pages': [{'status': 'ok'}]}]}})
        self.assertEqual(self.state('ai')['massgen']['status'], 'deferred')
        self.assertEqual(self.state('ai')['hermes']['status'], 'success')
        self.add(0, 'finalize', {'status': 'failed', 'results': [
            {'target': 'dcinside-singularity', 'status': 'partial'}]})
        self.assertEqual(self.state('finalize')['dcinside-singularity']['status'], 'failure')

    def test_optional_sample_uses_observed_size_and_does_not_mask_failures(self):
        with patch.object(self.client, 'batch', side_effect=RuntimeError('must stay private')) as save:
            record_run(None, {}, 'dc')
            record_run(self.client, {}, 'dc')
            save.assert_not_called()
            self.client._record_statement_usage([{'meta': {'rows_read': 12, 'rows_written': 3,
                                                            'size_after': 65536}}], ['test'])
            with contextlib.redirect_stderr(io.StringIO()) as stream:
                record_run(self.client, {'status': 'failed'}, 'dc')
            self.assertNotIn('private', stream.getvalue())
            self.assertEqual(save.call_args.args[0][0][1][2:5], [65536, 12, 3])

    def test_ai_listing_can_succeed_while_one_body_fails_and_another_is_deferred(self):
        source = {'source': 'gpters', 'status': 'partial', 'items': 20, 'discovery_status': 'ok',
                  'pages': [{'status': 'ok'}]}
        payload = {'status': 'partial', 'discovery': {'sources': [source], 'fetches': [
            {'source': 'gpters', 'status': status, 'error': 'private'}
            for status in ['ok', 'failed', 'deferred_rate_limit', 'cached']]},
            'items': [{'source': 'gpters', 'decision': 'include', 'title': 'private'},
                      {'source': 'gpters', 'decision': 'review'}, {'source': 'hermes', 'decision': 'include'}]}
        self.add(0, 'ai', payload)
        entry = self.state('ai')['gpters']
        self.assertEqual(entry['status'], 'partial')
        self.assertNotIn('success_at', entry)
        self.assertNotIn('private', str(entry))
        self.assertEqual(entry['intake'], dict(listing='success', listed=20, bodies=2, incomplete=1,
                                               held=1, decisions=2, included=1))
        source.update(status='failed', discovery_status='failed', pages=[{'status': 'failed'}], items=0)
        self.add(5, 'ai', {'status': 'partial', 'discovery': {'sources': [source]}})
        latest = self.state('ai')['gpters']
        self.assertEqual(latest['listing_success_at'], entry['at'])
        self.assertEqual(latest['intake']['listing'], 'failure')
        self.assertEqual(latest['intake']['included'], 0)
        self.add(8, 'ai', {'status': 'success', 'discovery': {'sources': [
            {'source': 'gpters', 'status': 'not_due', 'pages': []}]}})
        self.assertEqual(self.state('ai')['gpters'], latest)

    def test_game_decision_counts_are_bounded_and_removed_on_failure(self):
        self.add(0, 'game', dict(status='completed', decision_count=5, review_count=1, included_count=3,
                                  duplicate_count=1, display_variant_count=1, already_evaluated_count=6,
                                  unverified_link_count=3, body='private'))
        entry = self.state('game')['pipeline']
        self.assertNotIn('private', str(entry))
        self.assertEqual(entry['intake'], dict(decisions=5, included=3, duplicates=1, review=1,
                                               variants=1, evaluated_before=6, unverified_links=3))
        self.add(1, 'game', dict(status='failed'))
        self.assertNotIn('intake', self.state('game')['pipeline'])

    def test_budget_and_an_aggregate_view_do_not_advance_the_listing_success_clock(self):
        page = {'source': 'gpters', 'items': 2, 'discovery_status': 'ok', 'status': 'ok',
                'pages': [{'status': 'ok', 'scope': {'aggregate_view': {'verified': True}}}]}
        result = {'status': 'partial', 'discovery': {'sources': [page]}}
        self.add(0, 'ai', result)
        self.assertEqual(self.state('ai')['gpters']['intake']['listing'], 'deferred')
        page['pages'] = [{'status': 'ok'}, {'status': 'deferred_budget'}]
        self.add(1, 'ai', result)
        self.assertEqual(self.state('ai')['gpters']['intake']['listing'], 'partial')
        self.assertNotIn('listing_success_at', self.state('ai')['gpters'])

    def test_other_sources_heartbeat_cannot_replace_the_last_real_ai_attempt(self):
        self.add(0, 'ai', {'status': 'partial', 'discovery': {'sources': [
            {'source': 'massgen', 'status': 'failed', 'pages': [{'status': 'blocked'}]},
            {'source': 'hermes', 'pages': [{'status': 'ok'}]}]}})
        before = self.state('ai')
        self.add(60, 'ai', {'status': 'success', 'discovery': {'sources': [
            {'source': 'massgen', 'status': 'not_due', 'pages': []},
            {'source': 'hermes', 'status': 'not_due', 'pages': []},
            {'source': 'anthropic', 'status': 'ok', 'pages': [{'status': 'ok'}]}]}})
        after = self.state('ai')
        for source in ['massgen', 'hermes']:
            self.assertEqual(before[source], after[source])
        self.assertEqual(after['anthropic']['status'], 'success')

    def test_history_costs_are_counted_once_without_affecting_collection_health(self):
        def sample(delta, history):
            for sql, args in statements('ai', {'status': 'not_due'}, dict(rows_read=7, rows_written=4),
                                        123456, START + timedelta(minutes=delta), history=history):
                self.db.execute(sql, args)

        sample(0, dict(status='success', rows_read=14, rows_written=3, reports=2, secret='private'))
        state = self.state('ai')
        self.assertEqual(list(state['_usage']['ai'].values()), [['2026-12-12', 21, 7, 1]])
        self.assertEqual(state['history']['reports'], 2)
        self.assertNotIn('private', str(state))
        sample(1, dict(status='failure', reports=1700, rows_read=None, rows_written=-1))
        after = self.state('ai')
        self.assertNotIn('reports', after['history'])
        self.assertEqual(after['history']['success_at'], state['history']['success_at'])
        self.assertTrue(after['history']['problem_at'])
        self.assertEqual(after['pipeline']['status'], state['pipeline']['status'])
        self.assertEqual(self.db.execute('SELECT rows_read,rows_written,runs,size_bytes FROM operations_hourly')
                         .fetchone(), (28, 11, 2, 123456))

    def test_same_job_distinct_topic_client_keeps_game_source_clocks(self):
        self.add()
        self.add(1, 'topics', {'status': 'partial', 'text': 'private'})
        topic = self.state('game')['topics']
        self.assertEqual(topic['status'], 'partial')
        self.assertNotIn('private', str(topic))
        self.assertEqual(self.state('game')['inven']['success_at'], '2026-12-12T23:50:00Z')
        self.add(2)
        self.assertEqual(self.state('game')['topics'], topic)
        self.add(3, 'topics', {'status': 'completed'})
        after = self.state('game')
        self.assertEqual(after['topics']['problem_at'], topic['problem_at'])
        self.assertEqual(after['topics']['status'], 'success')
        self.assertEqual(after['pipeline']['at'], '2026-12-12T23:52:00Z')
        self.assertEqual(self.db.execute('SELECT rows_read,rows_written,runs FROM operations_hourly')
                         .fetchone(), (892, 84, 4))

    def test_finalization_summarizes_progress_without_paths_and_preserves_hard_failure(self):
        key = 'dcinside-singularity'
        row = {'target': key, 'status': 'partial', 'phases': [
            {'run_type': 'finalize_recent', 'status': 'partial', 'stop_reason': 'deep_time_reservation',
             'committed_intervals': 36, 'unordered_pages': [7121, 7122, 7121]},
            {'run_type': 'backfill_history', 'status': 'partial', 'stop_reason': 'request_timeout_budget',
             'committed_intervals': 88}]}
        row['recent_coverage'] = {'id_window': 4096, 'open_gaps': 0, 'unchecked_ids': 0, 'seen_in_gaps': 0,
                                  'data': 'unsent'}
        self.add(0, 'finalize', {'status': 'partial', 'results': [row]})
        state = self.state('finalize')
        self.assertEqual(state['pipeline']['status'], 'partial')
        self.assertEqual(state[key]['status'], 'partial')
        self.assertEqual((state[key]['intervals'], state[key]['unordered']), (36, 2))
        self.assertEqual((state[key]['id_window'], state[key]['open_gaps'], state[key]['unchecked_ids']),
                         (4096, 0, 0))
        self.assertNotIn('unsent', str(state))
        self.assertEqual(state[key]['seen_in_gaps'], 0)
        self.assertNotIn('7121', str(state))
        self.add(1, 'finalize', {'status': 'failed', 'results': [{**row, 'persistence_error': 'PRIVATE'}]})
        self.assertEqual(self.state('finalize')[key]['status'], 'failure')
        self.assertNotIn('id_window', self.state('finalize')[key])
        self.assertNotIn('unchecked_ids', self.state('finalize')[key])
        self.assertNotIn('seen_in_gaps', self.state('finalize')[key])
        self.add(2, 'finalize', {'status': 'failed', 'results': [{'target': key, 'status': 'failed'}]})
        self.assertNotIn('intervals', self.state('finalize')[key])
        self.assertNotIn('unordered', self.state('finalize')[key])
        for i, seen in enumerate((3, True, 4, -1, '1', None), start=3):
            row['recent_coverage'].update(open_gaps=1, unchecked_ids=3, seen_in_gaps=seen)
            self.add(i, 'finalize', {'status': 'partial', 'results': [row]})
            self.assertEqual(self.state('finalize')[key].get('seen_in_gaps'), 3 if i == 3 else None)

    def test_analytics_snapshots_are_separate_and_rotate(self):
        with patch('crawler.operations._read_account_daily_usage') as read, patch.object(
                self.client, 'execute', side_effect=lambda sql, args, **_: self.db.execute(sql, args)):
            for offset in [*range(9), 0]:
                day = START.date() + timedelta(days=offset)
                read.return_value = {'utc_day': day.isoformat(), 'rows_written': 100, 'rows_read': offset}
                record_account(self.client, 'private', day)
            day = START.date() + timedelta(days=8)
            read.return_value = {'utc_day': day.isoformat(), 'rows_written': 75, 'rows_read': 24}
            record_account(self.client, 'private', day)
            self.assertEqual(self.db.execute('SELECT rows_read,rows_written FROM operations_account '
                'WHERE utc_day=?', (day.isoformat(),)).fetchone(), (8, 100))
        self.assertEqual(self.db.execute('SELECT count(*), min(rows_read),max(rows_read) '
                                         'FROM operations_account').fetchone(), (8, 1, 8))
        self.assertEqual(self.db.execute('SELECT count(*) FROM operations_hourly').fetchone(), (0,))
